//! Isolated local Tomcat installations and deployments. Never writes to CATALINA_HOME.
use crate::RunConfig;
use ide_core::{IdeError, IdeResult};
use quick_xml::{
    Reader, Writer,
    events::{BytesStart, Event},
};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    net::TcpListener,
    path::{Path, PathBuf},
};

fn invalid(e: impl std::fmt::Display) -> IdeError {
    IdeError::invalid(e.to_string())
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TomcatHome {
    pub version: String,
    #[serde(default)]
    pub libraries: Vec<String>,
    #[serde(default)]
    pub tomee: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub http_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub https_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub ajp_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub shutdown_port: Option<u16>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TomcatLogChunk {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub file: Option<String>,
    pub text: String,
    pub next_offset: u64,
    pub reset: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TomcatDeploymentInfo {
    pub index: u32,
    pub name: String,
    pub deployment: String,
    pub context_path: String,
    pub descriptor_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TomcatInstallation {
    pub path: String,
    pub version: String,
    #[serde(default)]
    pub libraries: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub base: Option<String>,
    #[serde(default)]
    pub tomee: bool,
}

pub fn is_tomee(home: &Path) -> bool {
    let Ok(entries) = fs::read_dir(home.join("lib")) else { return false };
    entries.flatten().any(|e| {
        e.path().file_name().and_then(|n| n.to_str()).is_some_and(|n| {
            let lower = n.to_ascii_lowercase();
            lower.ends_with(".jar") && (lower.starts_with("tomee-") || lower.starts_with("openejb-core-"))
        })
    })
}

pub fn read_server_xml_ports(xml: &str) -> (Option<u16>, Option<u16>, Option<u16>, Option<u16>) {
    let mut reader = Reader::from_str(xml);
    let mut http = None;
    let mut https = None;
    let mut ajp = None;
    let mut shutdown = None;
    while let Ok(event) = reader.read_event() {
        match event {
            Event::Eof => break,
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let name = tag.name().as_ref().to_owned();
                let attrs: Vec<(String, String)> = tag
                    .attributes()
                    .filter_map(|a| {
                        let a = a.ok()?;
                        let v = a.normalized_value(quick_xml::XmlVersion::Implicit1_0).ok()?.into_owned();
                        Some((a.key.as_ref().to_owned(), v))
                    })
                    .collect();
                let attr_val =
                    |k: &str| attrs.iter().find(|(key, _)| key.eq_ignore_ascii_case(k)).map(|(_, v)| v.as_str());
                let port = attr_val("port").and_then(|p| p.parse::<u16>().ok()).filter(|&p| p > 0);
                if name == "Server" && shutdown.is_none() {
                    shutdown = port;
                } else if name == "Connector" {
                    let protocol = attr_val("protocol").unwrap_or_default();
                    let ssl = attr_val("SSLEnabled").is_some_and(|v| v.eq_ignore_ascii_case("true"))
                        || attr_val("scheme").is_some_and(|v| v.eq_ignore_ascii_case("https"))
                        || attr_val("secure").is_some_and(|v| v.eq_ignore_ascii_case("true"));
                    let is_ajp = protocol.to_ascii_uppercase().contains("AJP");
                    if ssl && https.is_none() {
                        https = port;
                    } else if is_ajp && ajp.is_none() {
                        ajp = port;
                    } else if !ssl
                        && !is_ajp
                        && http.is_none()
                        && (protocol.is_empty() || protocol.contains("HTTP") || protocol.contains("Http"))
                    {
                        http = port;
                    }
                }
            }
            _ => {}
        }
    }
    (http, https, ajp, shutdown)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IdeaTomcatServer {
    pub name: String,
    pub home: PathBuf,
    pub base: Option<PathBuf>,
    pub libraries: Vec<String>,
}

pub fn parse_idea_app_servers(xml: &str, user_home: &Path) -> Vec<IdeaTomcatServer> {
    let home_str = user_home.to_string_lossy();
    let expand = |raw: &str| -> String { raw.replace("$USER_HOME$", &home_str) };
    let mut reader = Reader::from_str(xml);
    let mut servers: Vec<IdeaTomcatServer> = Vec::new();
    let mut lib_map: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    let mut cur_server_name: Option<String> = None;
    let mut cur_integration: Option<String> = None;
    let mut cur_home: Option<String> = None;
    let mut cur_base: Option<String> = None;
    let mut cur_lib_name: Option<String> = None;
    let mut in_classes = false;

    while let Ok(event) = reader.read_event() {
        match event {
            Event::Eof => break,
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let tag_name = tag.name().as_ref().to_owned();
                let attr = |key: &str| -> Option<String> {
                    tag.attributes().flatten().find(|a| a.key.as_ref().eq_ignore_ascii_case(key)).and_then(|a| {
                        a.normalized_value(quick_xml::XmlVersion::Implicit1_0).ok().map(|v| v.into_owned())
                    })
                };
                match tag_name.as_str() {
                    "ServerDK" => {
                        cur_server_name = attr("NAME");
                        cur_integration = None;
                        cur_home = None;
                        cur_base = None;
                    }
                    "option" if cur_server_name.is_some() => {
                        if let (Some(n), Some(v)) = (attr("name"), attr("value")) {
                            match n.as_str() {
                                "SOURCE_INTEGRATION_NAME" | "INTEGRATION_ID" => cur_integration = Some(v),
                                "CATALINA_HOME" if !v.trim().is_empty() => cur_home = Some(expand(v.trim())),
                                "CATALINA_BASE" if !v.trim().is_empty() => cur_base = Some(expand(v.trim())),
                                _ => {}
                            }
                        }
                    }
                    "library" => {
                        cur_lib_name = attr("name");
                    }
                    "CLASSES" if cur_lib_name.is_some() => {
                        in_classes = true;
                    }
                    "root" if in_classes && cur_lib_name.is_some() => {
                        if let Some(url) = attr("url") {
                            let cleaned =
                                url.strip_prefix("jar://").or_else(|| url.strip_prefix("file://")).unwrap_or(&url);
                            let cleaned = cleaned.strip_suffix("!/").unwrap_or(cleaned);
                            let expanded = expand(cleaned);
                            if !expanded.is_empty()
                                && let Some(ref lib_name) = cur_lib_name
                            {
                                lib_map.entry(lib_name.clone()).or_default().push(expanded);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Event::End(ref tag) => match tag.name().as_ref() {
                "ServerDK" => {
                    let is_tomcat =
                        cur_integration.as_deref().is_none_or(|i| i.contains("Tomcat") || i.contains("TomEE"));
                    if is_tomcat && let (Some(name), Some(home)) = (cur_server_name.take(), cur_home.take()) {
                        servers.push(IdeaTomcatServer {
                            name,
                            home: PathBuf::from(home),
                            base: cur_base.take().map(PathBuf::from),
                            libraries: Vec::new(),
                        });
                    }
                    cur_server_name = None;
                    cur_integration = None;
                    cur_home = None;
                    cur_base = None;
                }
                "CLASSES" => {
                    in_classes = false;
                }
                "library" => {
                    cur_lib_name = None;
                    in_classes = false;
                }
                _ => {}
            },
            _ => {}
        }
    }
    for srv in &mut servers {
        if let Some(libs) = lib_map.remove(&srv.name) {
            srv.libraries = libs;
        }
    }
    servers
}

pub fn discover_tomcat_libraries(home: &Path) -> Vec<String> {
    let lib_dir = home.join("lib");
    let mut out = Vec::new();
    for preferred in ["jsp-api.jar", "servlet-api.jar"] {
        let p = lib_dir.join(preferred);
        if p.is_file() {
            out.push(p.to_string_lossy().into_owned());
        }
    }
    if let Ok(entries) = fs::read_dir(&lib_dir) {
        let mut extras: Vec<String> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_file()
                    && p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.ends_with("-api.jar") && !matches!(n, "jsp-api.jar" | "servlet-api.jar"))
            })
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        extras.sort();
        out.extend(extras);
    }
    out
}

pub fn validate_home(home: &Path) -> IdeResult<TomcatHome> {
    if !(home.join("bin/catalina.sh").is_file() || home.join("bin/catalina.bat").is_file())
        || !home.join("lib/catalina.jar").is_file()
    {
        return Err(invalid("Tomcat home must contain bin/catalina.sh or bin/catalina.bat and lib/catalina.jar"));
    }
    let mut jar = zip::ZipArchive::new(fs::File::open(home.join("lib/catalina.jar"))?).map_err(invalid)?;
    let mut properties = String::new();
    jar.by_name("org/apache/catalina/util/ServerInfo.properties").map_err(invalid)?.read_to_string(&mut properties)?;
    let version =
        properties.lines().find_map(|l| l.strip_prefix("server.info=")).unwrap_or("Apache Tomcat").trim().to_owned();
    let libraries = discover_tomcat_libraries(home);
    let tomee = is_tomee(home);
    let (http_port, https_port, ajp_port, shutdown_port) = fs::read_to_string(home.join("conf/server.xml"))
        .ok()
        .map(|xml| read_server_xml_ports(&xml))
        .unwrap_or((None, None, None, None));
    Ok(TomcatHome { version, libraries, tomee, http_port, https_port, ajp_port, shutdown_port })
}

pub fn detect_installations() -> Vec<TomcatInstallation> {
    let mut seen = std::collections::HashSet::new();
    let mut found = Vec::new();
    let user_home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);

    if let Some(ref home) = user_home {
        let mut jetbrains_roots =
            vec![home.join("Library/Application Support/JetBrains"), home.join(".config/JetBrains")];
        if let Some(appdata) = std::env::var_os("APPDATA") {
            jetbrains_roots.push(PathBuf::from(appdata).join("JetBrains"));
        }
        for jb_root in jetbrains_roots {
            let Ok(entries) = fs::read_dir(&jb_root) else { continue };
            let mut idea_dirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("IntelliJIdea") || n.starts_with("IdeaIC"))
                })
                .collect();
            idea_dirs.sort_by(|a, b| b.cmp(a));
            for dir in idea_dirs {
                let xml_path = dir.join("options/javaeeAppServers.xml");
                let Ok(xml) = fs::read_to_string(&xml_path) else { continue };
                for srv in parse_idea_app_servers(&xml, home) {
                    let Ok(canon) = ide_core::canonicalize(&srv.home) else { continue };
                    if !seen.insert(canon.clone()) {
                        continue;
                    }
                    if let Ok(info) = validate_home(&canon) {
                        let base = srv
                            .base
                            .and_then(|b| ide_core::canonicalize(b).ok())
                            .filter(|b| b != &canon)
                            .map(|b| b.to_string_lossy().into_owned());
                        let libraries = if srv.libraries.is_empty() { info.libraries } else { srv.libraries };
                        found.push(TomcatInstallation {
                            path: canon.to_string_lossy().into_owned(),
                            version: info.version,
                            libraries,
                            name: Some(srv.name).filter(|s| !s.trim().is_empty()),
                            base,
                            tomee: info.tomee,
                        });
                    }
                }
            }
        }
    }

    let mut candidates = Vec::new();
    for var in ["CATALINA_HOME", "TOMCAT_HOME"] {
        if let Some(val) = std::env::var_os(var).filter(|v| !v.is_empty()) {
            candidates.push(PathBuf::from(val));
        }
    }
    for brew_opt in ["/opt/homebrew/opt", "/usr/local/opt"] {
        let opt = Path::new(brew_opt);
        if let Ok(entries) = fs::read_dir(opt) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                if name.to_string_lossy().starts_with("tomcat") {
                    candidates.push(entry.path().join("libexec"));
                    candidates.push(entry.path());
                }
            }
        }
    }
    let mut roots = vec![
        PathBuf::from("/Library"),
        PathBuf::from("/opt"),
        PathBuf::from("/usr/share"),
        PathBuf::from("/usr/local"),
        PathBuf::from("C:/Program Files/Apache Software Foundation"),
        PathBuf::from("C:/"),
    ];
    if let Some(ref home) = user_home {
        roots.push(home.join("Documents/tomcat"));
        roots.push(home.join("Documents"));
        roots.push(home.join("Downloads"));
        roots.push(home.join("Library"));
        roots.push(home.clone());
    }
    for root in roots {
        let Ok(entries) = fs::read_dir(&root) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name.starts_with("tomcat") || name.starts_with("apache-tomcat") || name.starts_with("apache-tomee") {
                candidates.push(entry.path());
                candidates.push(entry.path().join("libexec"));
            }
        }
    }
    for candidate in candidates {
        let Ok(canon) = ide_core::canonicalize(&candidate) else { continue };
        if !seen.insert(canon.clone()) {
            continue;
        }
        if let Ok(info) = validate_home(&canon) {
            found.push(TomcatInstallation {
                path: canon.to_string_lossy().into_owned(),
                version: info.version,
                libraries: info.libraries,
                name: None,
                base: None,
                tomee: info.tomee,
            });
        }
    }
    found
}

pub fn base_dir(cache: &Path, id: &str) -> PathBuf {
    // Stable and collision-free for configuration IDs, including Windows path characters.
    let key: String = id.as_bytes().iter().map(|b| format!("{b:02x}")).collect();
    cache.join("tomcat").join(key)
}

/// Resolve existing ancestors before comparing paths, including aliases of a not-yet-created base.
fn canonical_path(path: &Path) -> IdeResult<PathBuf> {
    let mut resolved = PathBuf::new();
    for component in std::path::absolute(path)?.components() {
        match component {
            std::path::Component::Prefix(_) => {
                resolved.push(component);
                continue;
            }
            std::path::Component::ParentDir => {
                resolved.pop();
            }
            std::path::Component::CurDir => {}
            _ => resolved.push(component),
        }
        match ide_core::canonicalize(&resolved) {
            Ok(path) => resolved = path,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && fs::symlink_metadata(&resolved).is_err() => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(resolved)
}

fn source_base_dir(root: &Path, config: &RunConfig) -> IdeResult<PathBuf> {
    let source = config
        .extras
        .params
        .get("tomcatBase")
        .filter(|s| !s.trim().is_empty())
        .or_else(|| config.extras.params.get("tomcatHome"))
        .ok_or_else(|| invalid("Choose a Tomcat installation directory"))?;
    canonical_path(&root.join(source.trim()))
}

/// All launch, build and update writes use this IDE-owned directory, never an installation source.
pub fn effective_base_dir(root: &Path, cache: &Path, config: &RunConfig) -> IdeResult<PathBuf> {
    let base = canonical_path(&base_dir(cache, &config.id))?;
    let home =
        config.extras.params.get("tomcatHome").ok_or_else(|| invalid("Choose a Tomcat installation directory"))?;
    for source in [canonical_path(&root.join(home.trim()))?, source_base_dir(root, config)?] {
        if base.starts_with(&source) || source.starts_with(&base) {
            return Err(invalid("IDE-managed Tomcat runtime directory must not overlap Tomcat home or base directory"));
        }
    }
    Ok(base)
}

/// The deployment fields of a Tomcat config; the first deployment keeps them as plain params.
const DEPLOYMENT_KEYS: [&str; 6] =
    ["deployment", "artifact", "artifactName", "deploymentPath", "contextPath", "contextDescriptor"];

/// One more deployment of a Tomcat config (IDEA's Deployment list), stored as JSON in
/// `extraDeployments`; the first one is the config's own params.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ExtraDeployment {
    deployment: Option<String>,
    artifact: Option<String>,
    artifact_name: Option<String>,
    deployment_path: Option<String>,
    context_path: Option<String>,
    context_descriptor: Option<String>,
    /// The artifact's module, as `cwd` is for the first deployment.
    module: Option<String>,
}

/// Every deployment of `config` as a config of its own: the first is `config`, each further one
/// carries its fields in place of the first's and `deploymentIndex` (from 1), which gives it its
/// own state directory (see [`state_dir`]).
pub fn deployment_configs(config: &RunConfig) -> IdeResult<Vec<RunConfig>> {
    let mut configs = vec![config.clone()];
    let Some(raw) = config.extras.params.get("extraDeployments").filter(|s| !s.trim().is_empty()) else {
        return Ok(configs);
    };
    let extras: Vec<ExtraDeployment> =
        serde_json::from_str(raw).map_err(|e| invalid(format!("Invalid Tomcat deployments: {e}")))?;
    for (i, extra) in extras.into_iter().enumerate() {
        let mut sub = config.clone();
        let p = &mut sub.extras.params;
        p.remove("extraDeployments");
        for key in DEPLOYMENT_KEYS {
            p.remove(key);
        }
        let fields = [
            ("deployment", extra.deployment),
            ("artifact", extra.artifact),
            ("artifactName", extra.artifact_name),
            ("deploymentPath", extra.deployment_path),
            ("contextPath", extra.context_path),
            ("contextDescriptor", extra.context_descriptor),
        ];
        for (key, value) in fields {
            if let Some(value) = value.filter(|v| !v.is_empty()) {
                p.insert(key.into(), value);
            }
        }
        p.insert("deploymentIndex".into(), (i + 1).to_string());
        sub.cwd = extra.module.filter(|m| !m.is_empty()).map(|m| PathBuf::from(m).into());
        configs.push(sub);
    }
    Ok(configs)
}

/// Where a deployment keeps its built-archive records and exploded copy: the runtime base for
/// the first deployment, `deployments/<n>` below it for the others.
pub fn state_dir(base: &Path, config: &RunConfig) -> PathBuf {
    match config.extras.params.get("deploymentIndex").and_then(|i| i.parse::<u32>().ok()).filter(|i| *i > 0) {
        Some(i) => base.join("deployments").join(i.to_string()),
        None => base.to_path_buf(),
    }
}

/// The archive records a build leaves in a deployment's state directory, kept across launches.
const ARTIFACT_RECORDS: [&str; 4] =
    ["artifact-path.txt", "artifact-id.txt", "artifact-options.txt", "artifact-project.txt"];

pub fn free_port() -> IdeResult<u16> {
    Ok(TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

pub fn context_name(context: &str) -> IdeResult<String> {
    if context.is_empty() || context == "/" {
        return Ok("ROOT".into());
    }
    if !context.starts_with('/')
        || context.ends_with('/')
        || context[1..].split('/').any(|p| {
            p.is_empty() || p == "." || p == ".." || !p.chars().all(|c| c.is_alphanumeric() || "-_".contains(c))
        })
    {
        return Err(invalid("Context path must start with / and contain only letters, digits, /, - or _"));
    }
    Ok(context[1..].replace('/', "#"))
}

fn escape(text: &str) -> String {
    quick_xml::escape::escape(text).into_owned()
}

pub fn context_xml(doc_base: &Path, reload: bool) -> String {
    format!("<Context docBase=\"{}\" reloadable=\"{reload}\" />\n", escape(&doc_base.to_string_lossy()))
}

/// The web app's own `META-INF/context.xml`, from an exploded directory or a WAR.
fn app_context_xml(doc_base: &Path) -> Option<String> {
    if doc_base.is_dir() {
        return fs::read_to_string(doc_base.join("META-INF/context.xml")).ok();
    }
    let mut zip = zip::ZipArchive::new(fs::File::open(doc_base).ok()?).ok()?;
    let mut text = String::new();
    zip.by_name("META-INF/context.xml").ok()?.read_to_string(&mut text).ok()?;
    Some(text)
}

/// The context descriptor for `conf/Catalina/localhost`. Tomcat ignores the app's
/// `META-INF/context.xml` once a descriptor exists there, so its content (`<Resource>`,
/// `<Environment>`, `<Valve>`…) is carried over, with `docBase` and `reloadable` set by the IDE.
pub fn deployed_context_xml(doc_base: &Path, reload: bool) -> String {
    let Some(app) = app_context_xml(doc_base) else { return context_xml(doc_base, reload) };
    merge_context_xml(&app, doc_base, reload).unwrap_or_else(|e| {
        tracing::warn!("ignoring the web app's META-INF/context.xml: {e}");
        context_xml(doc_base, reload)
    })
}

pub fn deployed_context_xml_with_descriptor(
    doc_base: &Path,
    custom_descriptor: Option<&Path>,
    reload: bool,
) -> IdeResult<String> {
    let Some(custom) = custom_descriptor else {
        return Ok(deployed_context_xml(doc_base, reload));
    };
    let text = fs::read_to_string(custom)
        .map_err(|e| invalid(format!("Cannot read context descriptor {}: {e}", custom.display())))?;
    merge_context_xml(&text, doc_base, reload)
        .map_err(|e| invalid(format!("Invalid context descriptor {}: {e}", custom.display())))
}

fn merge_context_xml(app: &str, doc_base: &Path, reload: bool) -> IdeResult<String> {
    let mut reader = Reader::from_str(app);
    let mut writer = Writer::new(Vec::new());
    let mut root = false;
    loop {
        let event = reader.read_event().map_err(invalid)?;
        let event = match event {
            Event::Eof => break,
            Event::Start(ref tag) | Event::Empty(ref tag) if !root => {
                if tag.name().as_ref() != "Context" {
                    return Err(invalid("the root element is not <Context>"));
                }
                root = true;
                let mut new = BytesStart::new("Context");
                for a in tag.attributes() {
                    let a = a.map_err(invalid)?;
                    if !matches!(a.key.as_ref(), "docBase" | "reloadable" | "path") {
                        new.push_attribute(a);
                    }
                }
                new.push_attribute(("docBase", doc_base.to_string_lossy().as_ref()));
                new.push_attribute(("reloadable", if reload { "true" } else { "false" }));
                if matches!(event, Event::Empty(_)) { Event::Empty(new) } else { Event::Start(new) }
            }
            e => e,
        };
        writer.write_event(event).map_err(invalid)?;
    }
    if !root {
        return Err(invalid("no <Context> element"));
    }
    String::from_utf8(writer.into_inner()).map_err(invalid)
}

#[derive(Clone, Copy, Debug, Default)]
pub struct TomcatPorts {
    pub http: u16,
    pub https: Option<u16>,
    pub ajp: Option<u16>,
    pub shutdown: u16,
}

pub fn patch_server_xml(xml: &str, http: u16, shutdown: u16, secret: &str) -> IdeResult<String> {
    patch_server_xml_with_ports(xml, TomcatPorts { http, https: None, ajp: None, shutdown }, secret)
}

pub fn patch_server_xml_with_ports(xml: &str, ports: TomcatPorts, secret: &str) -> IdeResult<String> {
    let mut reader = Reader::from_str(xml);
    let mut writer = Writer::new(Vec::new());
    let mut http_found = false;
    let mut https_found = false;
    let mut ajp_found = false;
    loop {
        let event = reader.read_event().map_err(invalid)?;
        if matches!(event, Event::Eof) {
            break;
        }
        let event = match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let name = tag.name().as_ref().to_owned();
                let mut attrs: Vec<(String, String)> = tag
                    .attributes()
                    .map(|a| {
                        let a = a.map_err(invalid)?;
                        Ok((
                            a.key.as_ref().to_owned(),
                            a.normalized_value(quick_xml::XmlVersion::Implicit1_0).map_err(invalid)?.into_owned(),
                        ))
                    })
                    .collect::<IdeResult<_>>()?;
                let (protocol, ssl, ajp) = {
                    let attr_val =
                        |k: &str| attrs.iter().find(|(key, _)| key.eq_ignore_ascii_case(k)).map(|(_, v)| v.as_str());
                    let protocol = attr_val("protocol").unwrap_or_default().to_owned();
                    let ssl = attr_val("SSLEnabled").is_some_and(|v| v.eq_ignore_ascii_case("true"))
                        || attr_val("scheme").is_some_and(|v| v.eq_ignore_ascii_case("https"))
                        || attr_val("secure").is_some_and(|v| v.eq_ignore_ascii_case("true"));
                    let ajp = protocol.to_ascii_uppercase().contains("AJP");
                    (protocol, ssl, ajp)
                };
                let mut set = |key: &str, value: String| {
                    attrs.retain(|(k, _)| k != key);
                    attrs.push((key.into(), value));
                };
                match name.as_str() {
                    "Server" => {
                        set("port", ports.shutdown.to_string());
                        set("address", "127.0.0.1".into());
                        set("shutdown", secret.into());
                    }
                    "Connector" => {
                        if ssl && !https_found {
                            let p = ports.https.map_or_else(free_port, Ok)?;
                            set("port", p.to_string());
                            https_found = true;
                        } else if ajp && !ajp_found {
                            let p = ports.ajp.map_or_else(free_port, Ok)?;
                            set("port", p.to_string());
                            ajp_found = true;
                        } else if !ssl
                            && !ajp
                            && !http_found
                            && (protocol.is_empty() || protocol.contains("HTTP") || protocol.contains("Http"))
                        {
                            set("port", ports.http.to_string());
                            http_found = true;
                            if let Some(https_port) = ports.https {
                                set("redirectPort", https_port.to_string());
                            }
                        } else {
                            set("port", free_port()?.to_string());
                        }
                    }
                    "Engine" => set("name", "Catalina".into()),
                    "Host" => {
                        set("name", "localhost".into());
                        set("appBase", "webapps".into());
                        set("autoDeploy", "true".into());
                        set("deployOnStartup", "true".into());
                    }
                    _ => {}
                }
                let mut new = BytesStart::new(name);
                for (k, v) in &attrs {
                    new.push_attribute((k.as_str(), v.as_str()));
                }
                if matches!(event, Event::Empty(_)) { Event::Empty(new) } else { Event::Start(new) }
            }
            e => e.into_owned(),
        };
        writer.write_event(event).map_err(invalid)?;
    }
    if !http_found {
        return Err(invalid("Tomcat server.xml has no HTTP connector"));
    }
    if ports.https.is_some() && !https_found {
        return Err(invalid("Tomcat server.xml has no HTTPS connector"));
    }
    if ports.ajp.is_some() && !ajp_found {
        return Err(invalid("Tomcat server.xml has no AJP connector"));
    }
    String::from_utf8(writer.into_inner()).map_err(invalid)
}

enum InlineContexts<'a> {
    StripAll,
    StripConflicting(&'a std::collections::HashSet<String>),
}

/// Match the normalization performed by Tomcat's StandardContext.setPath.
fn inline_context_path(path: &str) -> String {
    let path = path.strip_suffix('/').unwrap_or(path);
    if path.is_empty() || path.starts_with('/') { path.into() } else { format!("/{path}") }
}

/// The URL path Tomcat gives the descriptor `<name>.xml`, where `ROOT` is the root context.
fn descriptor_context_path(name: &str) -> String {
    if name == "ROOT" { String::new() } else { format!("/{}", name.replace('#', "/")) }
}

fn strip_inline_contexts(xml: &str, contexts: InlineContexts<'_>) -> IdeResult<String> {
    let mut reader = Reader::from_str(xml);
    let mut writer = Writer::new(Vec::new());
    let mut host_elements = Vec::new();
    loop {
        let event = reader.read_event().map_err(invalid)?;
        if let Event::Start(tag) | Event::Empty(tag) = &event
            && host_elements.last() == Some(&true)
            && tag.name().as_ref() == "Context"
        {
            let strip = match contexts {
                InlineContexts::StripAll => true,
                InlineContexts::StripConflicting(deployed) => {
                    let path = tag
                        .try_get_attribute("path")
                        .map_err(invalid)?
                        .map(|attr| {
                            attr.normalized_value(quick_xml::XmlVersion::Implicit1_0)
                                .map(|value| inline_context_path(&value))
                        })
                        .transpose()
                        .map_err(invalid)?
                        .unwrap_or_default();
                    deployed.contains(&path)
                }
            };
            if strip {
                if matches!(event, Event::Start(_)) {
                    reader.read_to_end(tag.name()).map_err(invalid)?;
                }
                continue;
            }
        }
        match &event {
            Event::Eof => break,
            Event::Start(tag) => host_elements.push(tag.name().as_ref() == "Host"),
            Event::End(_) => {
                host_elements.pop();
            }
            _ => {}
        }
        writer.write_event(event).map_err(invalid)?;
    }
    String::from_utf8(writer.into_inner()).map_err(invalid)
}

fn copy_tree(from: &Path, to: &Path) -> IdeResult<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Synchronize an archive into a private exploded deployment, preserving unchanged class timestamps.
pub fn explode(war: &Path, destination: &Path, resources_only: bool) -> IdeResult<()> {
    explode_files(war, destination, resources_only).map(drop)
}

fn explode_files(
    war: &Path,
    destination: &Path,
    resources_only: bool,
) -> IdeResult<std::collections::HashSet<PathBuf>> {
    let mut zip = zip::ZipArchive::new(fs::File::open(war)?).map_err(invalid)?;
    fs::create_dir_all(destination)?;
    let mut expected = std::collections::HashSet::new();
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(invalid)?;
        let path = entry.enclosed_name().ok_or_else(|| invalid("WAR contains an invalid path"))?;
        expected.insert(path.clone());
        if entry.is_dir() {
            continue;
        }
        if resources_only && (path.extension().is_some_and(|e| e == "class") || path.starts_with("WEB-INF/lib")) {
            continue;
        }
        let target = destination.join(&path);
        let mut bytes = Vec::new();
        entry.read_to_end(&mut bytes)?;
        if fs::read(&target).ok().as_deref() != Some(&bytes) {
            fs::create_dir_all(target.parent().unwrap())?;
            fs::write(target, bytes)?;
        }
    }
    fn remove_stale(
        root: &Path,
        dir: &Path,
        expected: &std::collections::HashSet<PathBuf>,
        resources: bool,
    ) -> IdeResult<()> {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if entry.file_type()?.is_dir() {
                remove_stale(root, &path, expected, resources)?;
            } else {
                let rel = path.strip_prefix(root).map_err(invalid)?;
                if !expected.contains(rel)
                    && !(resources && (rel.extension().is_some_and(|e| e == "class") || rel.starts_with("WEB-INF/lib")))
                {
                    fs::remove_file(path)?;
                }
            }
        }
        Ok(())
    }
    remove_stale(destination, destination, &expected, resources_only)?;
    Ok(expected)
}

/// A dependency module's compiled output and the deployment archive that packages it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LibModule {
    /// The module's output directory (its compiled classes and resources).
    pub output: PathBuf,
    /// The archive under the deployment (`WEB-INF/lib/<name>.jar`) that packages the module.
    pub jar: PathBuf,
}

/// Result of [`sync_outputs`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TomcatSyncResult {
    /// The deployment now carries the module's current classes and web resources.
    pub synced: bool,
    /// A class was added or removed, or a resource entry left a dependency module's archive:
    /// HotSwap cannot apply it, so the webapp needs a reload. A changed resource is copied to
    /// `WEB-INF/classes` instead and doesn't need one.
    pub reload: bool,
    /// The class files this sync wrote to the deployment, from the module output directories.
    /// Only these changed: a build can write every class of a module without changing them
    /// (e.g. a from-scratch build), and HotSwap must not try to redefine all of those.
    #[serde(default)]
    pub changed_classes: Vec<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct SyncManifest {
    files: std::collections::BTreeSet<String>,
    dependencies: Option<std::collections::BTreeSet<PathBuf>>,
    resources_only: bool,
    /// The entries each dependency module has in its archive, by deployment-relative jar path.
    #[serde(default)]
    jars: std::collections::BTreeMap<String, std::collections::BTreeSet<String>>,
    /// Classes a resources-only update left out of those archives.
    #[serde(default)]
    pending: std::collections::BTreeMap<String, std::collections::BTreeSet<String>>,
    /// Content snapshots of the dependency files (`dependencies` that are files), so a build
    /// refreshing a local repository jar's timestamp without changing it (e.g. Maven's
    /// `purge-local-repository`) isn't taken for a changed dependency.
    #[serde(default)]
    dependency_stamps: std::collections::BTreeMap<PathBuf, DependencyStamp>,
}

/// A dependency file's size, timestamp and content fingerprint when it was last synchronized.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct DependencyStamp {
    size: u64,
    modified_ns: u128,
    hash: u64,
}

fn modified_ns(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos())
}

/// A 64-bit FNV-1a fingerprint of a file's content.
fn content_hash(path: &Path) -> IdeResult<u64> {
    let mut file = fs::File::open(path)?;
    let mut buf = [0u8; 64 * 1024];
    let mut hash: u64 = 0xcbf29ce484222325;
    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        for &byte in &buf[..read] {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
    }
    Ok(hash)
}

impl DependencyStamp {
    fn read(path: &Path, meta: &fs::Metadata) -> IdeResult<Self> {
        Ok(Self { size: meta.len(), modified_ns: modified_ns(meta), hash: content_hash(path)? })
    }

    /// Same size and timestamp: the file wasn't touched since the snapshot, no need to hash it.
    fn matches(&self, meta: &fs::Metadata) -> bool {
        self.size == meta.len() && self.modified_ns == modified_ns(meta)
    }
}

/// Whether the exploded `deployment` holds the same `WEB-INF/lib` jar the classpath names at
/// `path`: what the WAR packaged for it when the deployment was exploded.
fn deployed_copy_matches(deployment: &Path, path: &Path) -> IdeResult<bool> {
    let lib = deployment.join("WEB-INF/lib");
    let current = match fs::metadata(path) {
        Ok(meta) if meta.is_file() => meta,
        _ => return Ok(false),
    };
    let hash = content_hash(path)?;
    let same = |candidate: &Path| -> bool {
        fs::metadata(candidate).is_ok_and(|original| {
            original.is_file()
                && original.len() == current.len()
                && content_hash(candidate).ok().as_ref() == Some(&hash)
        })
    };
    let Some(name) = path.file_name() else { return Ok(false) };
    let exact = lib.join(name);
    if exact.is_file() {
        return Ok(same(&exact));
    }
    // A WAR can package a dependency under another name: Maven SNAPSHOTs under their timestamped
    // name (`artifact-1.0-20261216.042127-323.jar`), builds with a custom final name or
    // classifier, Gradle's resolved version. Compare the packaged jars by size and content.
    let Ok(entries) = fs::read_dir(&lib) else { return Ok(false) };
    Ok(entries.flatten().any(|entry| {
        let candidate = entry.path();
        candidate.extension().is_some_and(|e| e.eq_ignore_ascii_case("jar")) && same(&candidate)
    }))
}

impl SyncManifest {
    fn save(&self, base: &Path) -> IdeResult<()> {
        fs::write(base.join("synced-files.json"), serde_json::to_vec(self).map_err(invalid)?)?;
        Ok(())
    }
}

// Only source-backed entries belong to the incremental copier. Generated files and
// overlays in the WAR must survive deletions from the module's source trees.
fn record_deployment(
    base: &Path,
    module: &Path,
    entries: std::collections::HashSet<PathBuf>,
    resources_only: bool,
) -> IdeResult<()> {
    let mut sources = web_sources(module);
    for path in ["target/classes", "src/main/resources", "build/classes/java/main", "build/resources/main"] {
        sources.push((module.join(path), PathBuf::from("WEB-INF/classes")));
    }
    sources.retain(|(source, _)| source.is_dir());
    let files = entries
        .into_iter()
        .filter(|entry| {
            sources
                .iter()
                .any(|(source, prefix)| entry.strip_prefix(prefix).is_ok_and(|rel| source.join(rel).is_file()))
        })
        .map(|entry| entry.to_string_lossy().replace('\\', "/"))
        .collect();
    SyncManifest { files, resources_only, ..Default::default() }.save(base)
}

/// Updates the exploded artifact deployment from the module's own class output directories and
/// its web resources ([`web_sources`]), file by file and only what changed, instead of
/// rebuilding and re-exploding the WAR. Dependency modules' output directories are packaged in
/// `WEB-INF/lib`: `lib_modules` maps each to its archive, which is patched entry by entry.
/// `module` and `class_paths` are absolute. `synced: false`: not possible this way (not deployed
/// from the artifact yet, the module's output isn't on the classpath, a changed dependency has no
/// archive, or a build file changed) — rebuild the WAR instead.
pub fn sync_outputs(
    base: &Path,
    module: &Path,
    class_paths: &[PathBuf],
    cached_output: Option<&Path>,
    resources_only: bool,
    lib_modules: &[LibModule],
) -> IdeResult<TomcatSyncResult> {
    let unsupported = TomcatSyncResult::default();
    let dest = base.join("deployment");
    let manifest = base.join("synced-files.json");
    let since = [base.join("artifact-path.txt"), manifest.clone()]
        .iter()
        .filter_map(|p| fs::metadata(p).and_then(|m| m.modified()).ok())
        .max();
    let Some(since) = since else { return Ok(unsupported) };
    if !dest.join("WEB-INF").is_dir() {
        // A Project Structure exploded artifact is deployed from its own directory, which its build
        // updates in place, file by file.
        let in_place =
            fs::read_to_string(base.join("artifact-path.txt")).is_ok_and(|path| Path::new(path.trim()).is_dir());
        if in_place {
            tracing::info!("Tomcat update: building the exploded artifact in place");
        } else {
            tracing::info!("Tomcat update needs a WAR rebuild: the deployment has no WEB-INF");
        }
        return Ok(unsupported);
    }
    // The IDE builds outside the source tree. Only the WAR module's own output belongs in WEB-INF/classes.
    let (own, others): (Vec<_>, Vec<_>) = class_paths
        .iter()
        .filter(|p| p.is_dir())
        .partition(|p| cached_output.map_or_else(|| p.starts_with(module), |out| p.as_path() == out));
    if own.is_empty() {
        tracing::info!("Tomcat update needs a WAR rebuild: no module output on the classpath");
        return Ok(unsupported);
    }
    let previous = match fs::read(&manifest) {
        Ok(bytes) => match serde_json::from_slice::<SyncManifest>(&bytes) {
            Ok(state) => state,
            Err(_) => {
                tracing::info!("Tomcat update needs a WAR rebuild: unreadable sync state");
                return Ok(unsupported);
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => SyncManifest::default(),
        Err(e) => return Err(e.into()),
    };
    // A resource-only extraction leaves WEB-INF/lib untouched. The next class update
    // must install the full archive, even if a subsequent build writes no new class.
    if previous.resources_only && !resources_only {
        tracing::info!("Tomcat update needs a WAR rebuild: the deployment was extracted for a resources-only update");
        return Ok(unsupported);
    }
    let (sources, filtered) = web_layout(module);
    if filtered {
        tracing::info!("Tomcat update needs a WAR rebuild: web resources are filtered");
        return Ok(unsupported);
    }
    let dependencies: std::collections::BTreeSet<_> =
        class_paths.iter().filter(|p| !own.contains(p)).cloned().collect();
    // The archive owns WEB-INF/lib. Detect additions and removals, including jars with
    // old timestamps, and build file edits before the first incremental update.
    let newer = |path: &Path| fs::metadata(path).and_then(|m| m.modified()).is_ok_and(|time| time > since);
    if ["pom.xml", "build.gradle", "build.gradle.kts"].iter().any(|name| newer(&module.join(name))) {
        tracing::info!("Tomcat update needs a WAR rebuild: a build file changed");
        return Ok(unsupported);
    }
    if previous.dependencies.as_ref().is_some_and(|old| old != &dependencies) {
        tracing::info!("Tomcat update needs a WAR rebuild: the classpath dependencies changed");
        return Ok(unsupported);
    }
    // Dependency files are compared by content, not only by timestamp: a build can re-resolve
    // a local repository jar without changing it (Maven's `purge-local-repository`), refreshing
    // its timestamp on every update.
    let mut dependency_stamps = std::collections::BTreeMap::new();
    for path in dependencies.iter().filter(|p| p.is_file()) {
        let meta = fs::metadata(path)?;
        let old = previous.dependency_stamps.get(path);
        if let Some(old) = old.filter(|stamp| stamp.matches(&meta)) {
            dependency_stamps.insert(path.clone(), old.clone());
            continue;
        }
        let changed = match old {
            Some(old) => old.size != meta.len() || old.hash != content_hash(path)?,
            // No snapshot yet (just deployed, or a manifest from an older version): the exploded
            // WAR has the jar it packaged under the same name.
            None => newer(path) && !deployed_copy_matches(&dest, path)?,
        };
        if changed {
            tracing::info!("Tomcat update needs a WAR rebuild: dependency {} changed", path.display());
            return Ok(unsupported);
        }
        dependency_stamps.insert(path.clone(), DependencyStamp::read(path, &meta)?);
    }
    // A dependency module's output that changed since the last sync is patched into the archive
    // that packages it; without an archive (an external directory, a module the build doesn't
    // package) the WAR has to be rebuilt.
    let mut jars = previous.jars.clone();
    let mut pending = previous.pending.clone();
    let mut reload = false;
    let mut changed_classes = Vec::new();
    let mut current = std::collections::BTreeSet::new();
    let classes = dest.join("WEB-INF/classes");
    // One archive can hold several outputs (Java and Kotlin classes).
    let mut outputs: std::collections::BTreeMap<String, Vec<&Path>> = Default::default();
    for dir in &others {
        if let Some(lib) = lib_modules.iter().find(|m| &m.output == *dir) {
            outputs.entry(lib.jar.to_string_lossy().replace('\\', "/")).or_default().push(dir);
        } else if modified_since(dir, since) {
            tracing::info!("Tomcat update needs a WAR rebuild: no archive packages {}", dir.display());
            return Ok(unsupported);
        }
    }
    for (key, dirs) in outputs {
        let archive = dest.join(&key);
        if !key.starts_with("WEB-INF/lib/") || key.contains("..") || !archive.is_file() {
            tracing::info!("Tomcat update needs a WAR rebuild: missing archive {key}");
            return Ok(unsupported);
        }
        let left_out = pending.remove(&key).unwrap_or_default();
        let Some(patched) =
            sync_jar(&dirs, &archive, since, jars.get(&key), &left_out, resources_only, &classes, &mut current)?
        else {
            tracing::info!("Tomcat update needs a WAR rebuild: {key} has classes its module doesn't");
            return Ok(unsupported);
        };
        reload |= patched.reload;
        changed_classes.extend(patched.classes);
        if !patched.pending.is_empty() {
            pending.insert(key.clone(), patched.pending);
        }
        jars.insert(key, patched.entries);
    }
    for dir in own {
        sync_tree(
            dir,
            dir,
            &classes,
            Path::new("WEB-INF/classes"),
            resources_only,
            &mut current,
            &mut changed_classes,
            &mut reload,
        )?;
    }
    for (dir, target) in sources {
        if dir.is_dir() {
            sync_tree(
                &dir,
                &dir,
                &dest.join(&target),
                &target,
                resources_only,
                &mut current,
                &mut changed_classes,
                &mut reload,
            )?;
        }
    }
    if resources_only {
        current.extend(previous.files.iter().filter(|p| p.ends_with(".class")).cloned());
    }
    for rel in previous.files.difference(&current) {
        let path = dest.join(rel);
        if path.is_file() {
            fs::remove_file(path)?;
            // A class the module no longer has: HotSwap cannot unload it.
            if rel.ends_with(".class") {
                reload = true;
            }
        }
    }
    let resources_only = previous.resources_only;
    SyncManifest { files: current, dependencies: Some(dependencies), resources_only, jars, pending, dependency_stamps }
        .save(base)?;
    Ok(TomcatSyncResult { synced: true, reload, changed_classes })
}

/// The folders whose files the WAR puts at its root (or under the second path): the web app
/// folder (`src/main/webapp`, maven-war-plugin's `warSourceDirectory`, Gradle's
/// `webAppDirName` / `webAppDirectory`), then maven-war-plugin's `webResources`.
pub fn web_sources(module: &Path) -> Vec<(PathBuf, PathBuf)> {
    web_layout(module).0
}

fn web_layout(module: &Path) -> (Vec<(PathBuf, PathBuf)>, bool) {
    let rel = |dir: &str| {
        let dir = ["${project.basedir}/", "${basedir}/"].iter().find_map(|p| dir.strip_prefix(p)).unwrap_or(dir);
        module.join(dir.trim())
    };
    if let Ok(pom) = fs::read_to_string(module.join("pom.xml"))
        && let Some(war) = war_plugin(&pom)
    {
        let mut out = vec![(rel(tag(war, "warSourceDirectory").unwrap_or("src/main/webapp")), PathBuf::new())];
        let mut filtered = false;
        let mut rest = tag_block(war, "webResources").unwrap_or_default();
        while let Some(start) = rest.find("<resource>") {
            let end = rest[start..].find("</resource>").map_or(rest.len(), |e| start + e);
            let resource = &rest[start..end];
            filtered |= tag(resource, "filtering").is_some_and(|v| !v.eq_ignore_ascii_case("false"));
            if let Some(dir) = tag(resource, "directory") {
                out.push((rel(dir), PathBuf::from(tag(resource, "targetPath").unwrap_or_default())));
            }
            rest = &rest[end..];
        }
        return (out, filtered);
    }
    let gradle = ["build.gradle", "build.gradle.kts"].iter().find_map(|f| fs::read_to_string(module.join(f)).ok());
    let web_app_dir = gradle.as_deref().and_then(|text| {
        text.lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .find(|l| l.contains("webAppDirName") || l.contains("webAppDirectory"))
            .and_then(|l| l.split(['"', '\'']).nth(1).map(str::to_owned))
    });
    (vec![(rel(web_app_dir.as_deref().unwrap_or("src/main/webapp")), PathBuf::new())], false)
}

/// The `<plugin>` element of maven-war-plugin in `pom`, if it is configured there.
fn war_plugin(pom: &str) -> Option<&str> {
    let at = pom.find("<artifactId>maven-war-plugin</artifactId>")?;
    let start = pom[..at].rfind("<plugin>")?;
    let end = pom[at..].find("</plugin>").map_or(pom.len(), |e| at + e);
    Some(&pom[start..end])
}

/// The text of the first `<name>` element in `xml`.
fn tag<'a>(xml: &'a str, name: &str) -> Option<&'a str> {
    tag_block(xml, name).map(str::trim).filter(|t| !t.is_empty())
}

fn tag_block<'a>(xml: &'a str, name: &str) -> Option<&'a str> {
    let open = format!("<{name}>");
    let start = xml.find(&open)? + open.len();
    let end = start + xml[start..].find(&format!("</{name}>"))?;
    Some(&xml[start..end])
}

fn modified_since(dir: &Path, since: std::time::SystemTime) -> bool {
    let Ok(entries) = fs::read_dir(dir) else { return false };
    entries.flatten().any(|e| match e.file_type() {
        Ok(t) if t.is_dir() => modified_since(&e.path(), since),
        Ok(t) if t.is_file() => e.metadata().and_then(|m| m.modified()).is_ok_and(|m| m > since),
        _ => false,
    })
}

/// Copies changed files of `from` (below `root`) to `to`; unchanged files keep their timestamps,
/// so Tomcat only reloads when a class really changed. Records each source file as `prefix/rel`.
#[allow(clippy::too_many_arguments)]
fn sync_tree(
    root: &Path,
    from: &Path,
    to: &Path,
    prefix: &Path,
    resources_only: bool,
    seen: &mut std::collections::BTreeSet<String>,
    changed_classes: &mut Vec<String>,
    reload: &mut bool,
) -> IdeResult<()> {
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let path = entry.path();
        let kind = entry.file_type()?;
        if kind.is_dir() {
            sync_tree(root, &path, to, prefix, resources_only, seen, changed_classes, reload)?;
            continue;
        }
        if !kind.is_file() {
            continue;
        }
        let rel = path.strip_prefix(root).map_err(invalid)?;
        seen.insert(prefix.join(rel).to_string_lossy().replace('\\', "/"));
        if resources_only && rel.extension().is_some_and(|e| e == "class") {
            continue;
        }
        let target = to.join(rel);
        let bytes = fs::read(&path)?;
        if fs::read(&target).ok().as_deref() != Some(&bytes) {
            let existed = target.is_file();
            fs::create_dir_all(target.parent().unwrap_or(to))?;
            fs::write(&target, bytes)?;
            if rel.extension().is_some_and(|e| e == "class") {
                changed_classes.push(path.to_string_lossy().replace('\\', "/"));
                // A new class in WEB-INF/classes: HotSwap cannot define a class the JVM has never
                // loaded, and components a framework scans need the webapp to reload.
                if !existed && prefix.starts_with("WEB-INF/classes") {
                    *reload = true;
                }
            }
        }
    }
    Ok(())
}

/// The result of patching a dependency module's archive.
struct JarSync {
    /// The module's entries in the archive after the patch.
    entries: std::collections::BTreeSet<String>,
    /// Changed classes a resources-only update didn't write.
    pending: std::collections::BTreeSet<String>,
    /// A class entry was added or removed, or a resource entry was removed from the archive:
    /// the JVM cannot HotSwap it and a running webapp keeps the old archive, so the webapp needs
    /// a reload.
    reload: bool,
    /// The class files of the module outputs written to the archive.
    classes: Vec<String>,
}

/// Every entry name the other archives in `WEB-INF/lib` carry. A file in `WEB-INF/classes` would
/// override those archives as well, so a resource another archive also carries keeps the archive
/// patch (and the webapp reload) instead of being shadowed.
fn other_archive_entries(archive: &Path) -> std::collections::HashSet<String> {
    let mut names = std::collections::HashSet::new();
    let (Some(lib), Some(own)) = (archive.parent(), archive.file_name()) else { return names };
    let Ok(entries) = fs::read_dir(lib) else { return names };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file()
            || path.file_name() == Some(own)
            || !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("jar"))
        {
            continue;
        }
        let Ok(file) = fs::File::open(&path) else { continue };
        let Ok(mut zip) = zip::ZipArchive::new(std::io::BufReader::new(file)) else { continue };
        for i in 0..zip.len() {
            if let Ok(file) = zip.by_index_raw(i)
                && let Ok(name) = file.name()
            {
                names.insert(name.to_string());
            }
        }
    }
    names
}

/// Compiler-generated marker classes that carry no application code. A jar can contain them
/// while the module's incremental output doesn't: `package-info.java` with only Javadoc compiles
/// to no class in some builds, and `module-info.class` is packaged by the build tool.
fn is_generated_marker_class(name: &str) -> bool {
    name.ends_with("package-info.class") || name.ends_with("module-info.class")
}

/// A static web asset served one named resource at a time (html/js/css, images, fonts, media).
/// Only these are shadowed in `WEB-INF/classes`: frameworks load any other resource through a
/// `classpath*:` scan or directory listing (Spring XML, MyBatis mappers, message bundles,
/// service providers, migrations), where a shadow would be found alongside the archive's old
/// copy (duplicate bean definitions, duplicate mapper statements, a union of providers). Those
/// keep the archive patch and reload the webapp instead.
///
/// Nor is anything below `META-INF`: Tomcat serves `META-INF/resources` from the archives only,
/// unless the context sets `addWebinfClassesResources`.
fn static_web_resource(rel: &str) -> bool {
    if rel.starts_with("META-INF/") {
        return false;
    }
    let ext = rel.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "html"
            | "htm"
            | "js"
            | "mjs"
            | "css"
            | "map"
            | "json"
            | "wasm"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "svg"
            | "ico"
            | "webp"
            | "bmp"
            | "woff"
            | "woff2"
            | "ttf"
            | "eot"
            | "otf"
            | "mp4"
            | "webm"
            | "mp3"
            | "wav"
            | "ogg"
            | "pdf"
    )
}

/// Patches `archive` with the classes of the module's `outputs`, and copies its changed
/// static web resources to `classes` (`WEB-INF/classes`, which the webapp class loader reads
/// before the archives): a changed class replaces its entry, a changed static web resource
/// shadows the archive entry as a file Tomcat serves without reloading the webapp. Any other
/// resource (Spring XML, mappers, message bundles, service providers, migrations) keeps its
/// archive entry and asks for a reload: a framework loads it through a `classpath*:` scan or
/// directory listing that would find both the shadow and the archive's old copy. Files changed
/// or added after `since` replace or add their entries, files that were in both and are gone are
/// removed, and every other entry (manifests, build metadata, other modules' content) stays. A
/// file that is not newer and not in the archive was left out by the build. `pending`: the
/// classes an earlier resources-only update didn't write. `seen` collects the `WEB-INF/classes`
/// files this sync owns, so a resource that disappears takes its shadow file with it.
/// The archive is rewritten only when an entry really changed, so its timestamp keeps Tomcat
/// from reloading for nothing. `None`: the first update after the deployment, and the archive has
/// classes the module doesn't, either deleted ones or another library's. Generated marker classes
/// (`package-info`, `module-info`) are ignored: a build can leave them out without deleting them.
#[allow(clippy::too_many_arguments)]
fn sync_jar(
    outputs: &[&Path],
    archive: &Path,
    since: std::time::SystemTime,
    previous: Option<&std::collections::BTreeSet<String>>,
    pending: &std::collections::BTreeSet<String>,
    resources_only: bool,
    classes: &Path,
    seen: &mut std::collections::BTreeSet<String>,
) -> IdeResult<Option<JarSync>> {
    let mut files = std::collections::BTreeMap::new();
    for output in outputs {
        collect_files(output, output, &mut files)?;
    }
    // Shadows written by earlier updates stay: the archive keeps its old entry, so the class
    // loader still has to find the newer resource in WEB-INF/classes. `seen` is what the caller
    // keeps; anything it doesn't list is cleaned up after the sync. A module with shadows goes
    // through the full pass below, which reconciles them even when no file has a newer timestamp.
    let mut has_shadow = false;
    for rel in files.keys().filter(|rel| !rel.ends_with(".class")) {
        if classes.join(rel).is_file() {
            seen.insert(format!("WEB-INF/classes/{rel}"));
            has_shadow = true;
        }
    }
    let newer: std::collections::BTreeSet<&String> = files
        .iter()
        .filter(|(_, path)| fs::metadata(path).and_then(|m| m.modified()).is_ok_and(|time| time > since))
        .map(|(rel, _)| rel)
        .collect();
    let removed: Vec<&String> = previous.into_iter().flatten().filter(|rel| !files.contains_key(*rel)).collect();
    let mut zip = zip::ZipArchive::new(fs::File::open(archive)?).map_err(invalid)?;
    let unknown_class =
        |name: &str| name.ends_with(".class") && !files.contains_key(name) && !is_generated_marker_class(name);
    if newer.is_empty() && removed.is_empty() && pending.is_empty() && !has_shadow {
        if previous.is_none() {
            // Even with no new file, the module may have deleted a class the archive still has.
            let mut unknown = false;
            for i in 0..zip.len() {
                let Ok(file) = zip.by_index_raw(i) else { continue };
                let Ok(name) = file.name() else { continue };
                if unknown_class(&name) {
                    unknown = true;
                    break;
                }
            }
            if unknown {
                return Ok(None);
            }
        }
        let entries = match previous {
            Some(previous) => previous.clone(),
            None => files.into_keys().filter(|rel| zip.by_name(rel).is_ok()).collect(),
        };
        return Ok(Some(JarSync { entries, pending: Default::default(), reload: false, classes: Vec::new() }));
    }
    let mut entries: std::collections::BTreeMap<String, (Vec<u8>, Option<zip::DateTime>)> =
        std::collections::BTreeMap::new();
    let mut dirs: std::collections::BTreeMap<String, Option<zip::DateTime>> = std::collections::BTreeMap::new();
    for i in 0..zip.len() {
        let mut file = zip.by_index(i).map_err(invalid)?;
        let name = file.name().map_err(invalid)?.into_owned();
        let modified = file.last_modified();
        if file.is_dir() {
            dirs.insert(name, modified);
            continue;
        }
        let mut data = Vec::new();
        file.read_to_end(&mut data)?;
        entries.insert(name, (data, modified));
    }
    drop(zip);
    if previous.is_none() && entries.keys().any(|name| unknown_class(name)) {
        return Ok(None);
    }
    let mut result =
        JarSync { entries: Default::default(), pending: Default::default(), reload: false, classes: Vec::new() };
    let mut changed = false;
    // Read from the other archives only when a resource actually changed.
    let mut other_entries: Option<std::collections::HashSet<String>> = None;
    for name in removed {
        if resources_only && name.ends_with(".class") {
            result.entries.insert(name.clone());
        } else if entries.remove(name).is_some() {
            changed = true;
            result.reload = true;
        }
    }
    for (rel, path) in &files {
        let is_class = rel.ends_with(".class");
        let shadow_exists = !is_class && classes.join(rel).is_file();
        let packaged = entries.contains_key(rel);
        if !packaged && !newer.contains(rel) && !pending.contains(rel) && !shadow_exists {
            continue;
        }
        let data = fs::read(path)?;
        if entries.get(rel).is_some_and(|(current, _)| *current == data) {
            result.entries.insert(rel.clone());
            // The archive has the current content: a shadow from an earlier update is stale.
            if !is_class {
                let shadow = classes.join(rel);
                if shadow.is_file() {
                    fs::remove_file(&shadow)?;
                    seen.remove(&format!("WEB-INF/classes/{rel}"));
                }
            }
            continue;
        }
        if resources_only && is_class {
            result.pending.insert(rel.clone());
            if packaged {
                result.entries.insert(rel.clone());
            }
            continue;
        }
        result.entries.insert(rel.clone());
        if !is_class {
            let duplicated = other_entries.get_or_insert_with(|| other_archive_entries(archive)).contains(rel);
            if !duplicated && static_web_resource(rel) {
                // Written to WEB-INF/classes instead of the archive: the webapp class loader
                // prefers that directory, and Tomcat reads it from disk without reloading the
                // webapp.
                let shadow = classes.join(rel);
                seen.insert(format!("WEB-INF/classes/{rel}"));
                if fs::read(&shadow).ok().as_deref() != Some(data.as_slice()) {
                    fs::create_dir_all(shadow.parent().unwrap_or(classes))?;
                    fs::write(&shadow, &data)?;
                }
                continue;
            }
            // Another archive carries this resource too, or a framework scans the classpath for
            // it: a shadow would override the other archive or make the scan find both copies,
            // so the resource keeps its archive entry and the webapp reloads for it.
            let shadow = classes.join(rel);
            if shadow.is_file() {
                fs::remove_file(&shadow)?;
                seen.remove(&format!("WEB-INF/classes/{rel}"));
            }
        }
        let modified = entries.get(rel).and_then(|(_, modified)| *modified);
        entries.insert(rel.clone(), (data, modified));
        changed = true;
        if is_class {
            result.classes.push(path.to_string_lossy().replace('\\', "/"));
        }
        // Only a changed class is HotSwappable; a resource two archives carry needs the reload.
        result.reload |= !packaged || !is_class;
    }
    if changed {
        write_archive(archive, &entries, &dirs)?;
    }
    Ok(Some(result))
}

/// Writes `entries` as the zip `archive`, replacing it when the file system allows. A running
/// Tomcat can hold the archive open so that renaming over it fails on Windows: then the archive
/// is overwritten in place instead, which Tomcat's open archive allows. Directory entries are
/// kept (and parents of file entries added when missing): Spring's `classpath*:` scanner locates
/// resources in a jar through its directory entries.
fn write_archive(
    archive: &Path,
    entries: &std::collections::BTreeMap<String, (Vec<u8>, Option<zip::DateTime>)>,
    dirs: &std::collections::BTreeMap<String, Option<zip::DateTime>>,
) -> IdeResult<()> {
    let tmp = archive.with_extension("jar.sync-tmp");
    let mut all_dirs = dirs.clone();
    for name in entries.keys() {
        let mut end = 0;
        while let Some(pos) = name[end..].find('/') {
            end += pos + 1;
            all_dirs.entry(name[..end].to_string()).or_insert(None);
        }
    }
    let write = || -> IdeResult<()> {
        let file = fs::File::create(&tmp)?;
        let mut zip = zip::ZipWriter::new(file);
        for (name, modified) in &all_dirs {
            let mut options =
                zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            if let Some(time) = modified {
                options = options.last_modified_time(*time);
            }
            zip.add_directory(name.as_str(), options).map_err(invalid)?;
        }
        for (name, (data, modified)) in entries {
            let mut options =
                zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            if let Some(time) = modified {
                options = options.last_modified_time(*time);
            }
            zip.start_file(name.as_str(), options).map_err(invalid)?;
            std::io::Write::write_all(&mut zip, data)?;
        }
        zip.finish().map_err(invalid)?;
        Ok(())
    };
    if let Err(e) = write().and_then(|()| {
        fs::rename(&tmp, archive).or_else(|_| fs::copy(&tmp, archive).map(|_| ())).map_err(IdeError::from)
    }) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    let _ = fs::remove_file(&tmp);
    Ok(())
}

/// Every file below `dir`, keyed by its `/`-separated path relative to `root`.
fn collect_files(root: &Path, dir: &Path, files: &mut std::collections::BTreeMap<String, PathBuf>) -> IdeResult<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let kind = entry.file_type()?;
        if kind.is_dir() {
            collect_files(root, &path, files)?;
        } else if kind.is_file() {
            let rel = path.strip_prefix(root).map_err(invalid)?.to_string_lossy().replace('\\', "/");
            files.insert(rel, path);
        }
    }
    Ok(())
}

/// A built `*.war` under a module's usual output directory (`target/`, `build/libs/`).
fn is_war(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("war"))
}

/// The module directory a config's `cwd` names (absolute, or relative to the project root).
fn module_dir(root: &Path, module: Option<&Path>) -> PathBuf {
    match module {
        Some(m) if m.is_absolute() => m.to_path_buf(),
        Some(m) => root.join(m),
        None => root.to_path_buf(),
    }
}

/// The module directory a Tomcat config's WAR belongs to. Created configs carry it as `cwd`
/// (set from the selected artifact); when it is missing, the selected artifact id still names
/// the module — `maven:<pom>` its POM, `gradle:…` its build — instead of falling back to the
/// project root, whose own `src` rarely exists and would make every launch look current.
fn artifact_module_dir(root: &Path, config: &RunConfig) -> PathBuf {
    if config.cwd.is_some() {
        return module_dir(root, config.cwd.as_ref().map(|c| c.0.as_path()));
    }
    let selected = config.extras.params.get("artifact").filter(|s| !s.is_empty());
    if let Some(id) = selected {
        if let Some(pom) = id.strip_prefix("maven:") {
            // `maven:pom.xml` is the root module itself.
            return match Path::new(pom).parent().filter(|p| !p.as_os_str().is_empty()) {
                Some(dir) => root.join(dir),
                None => root.to_path_buf(),
            };
        }
        if let Some(rest) = id.strip_prefix("gradle:") {
            // `gradle:<project path>` for the root build, else `gradle:["<build dir>", "<path>"]`.
            if let Ok((dir, path)) = serde_json::from_str::<(String, String)>(rest) {
                return root.join(gradle_module_dir(&dir, &path));
            }
            if !rest.trim_matches(':').is_empty() {
                return root.join(gradle_module_dir("", rest));
            }
        }
    }
    root.to_path_buf()
}

/// Maps a Gradle project path (`:` for the build itself, `:web` for a subproject) below its
/// build directory. Custom `projectDir` mappings are invisible here, so this is the
/// conventional layout; still closer than the project root.
fn gradle_module_dir(dir: &str, path: &str) -> PathBuf {
    let mut module = PathBuf::from(dir);
    let rel = path.trim_start_matches(':').replace(':', "/");
    if !rel.is_empty() {
        module.push(rel);
    }
    module
}

/// The newest modification time of `path` or, for a directory, anything below it.
fn newest_mtime_under(path: &Path) -> Option<std::time::SystemTime> {
    let meta = fs::metadata(path).ok()?;
    let mut newest = meta.modified().ok();
    if meta.is_dir() {
        for entry in fs::read_dir(path).ok()?.flatten() {
            if let Some(time) = newest_mtime_under(&entry.path())
                && newest.is_none_or(|cur| time > cur)
            {
                newest = Some(time);
            }
        }
    }
    newest
}

/// The newest `*.war` a build tool left in the module's output directories. Used when no
/// build ran this launch and nothing was recorded, so a project that was already built can
/// start directly (IDEA deploys the existing artifact instead of rebuilding it).
fn find_built_war(root: &Path, module: Option<&Path>) -> Option<PathBuf> {
    let module = module_dir(root, module);
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    for dir in [module.join("target"), module.join("build/libs")] {
        let Ok(entries) = fs::read_dir(dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() && is_war(&path) {
                let modified = entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
                if newest.as_ref().is_none_or(|(at, _)| modified > *at) {
                    newest = Some((modified, path));
                }
            }
        }
    }
    newest.map(|(_, path)| path)
}

fn recorded_artifact(base: &Path, config: &RunConfig) -> Option<PathBuf> {
    let id = fs::read_to_string(base.join("artifact-id.txt")).ok();
    let selected = config.extras.params.get("artifact").filter(|s| !s.is_empty());
    if selected.is_some_and(|s| id.as_deref().map(str::trim) != Some(s.as_str())) {
        return None;
    }
    let path = PathBuf::from(fs::read_to_string(base.join("artifact-path.txt")).ok()?.trim());
    // A later jar:jar goal can replace Maven's project.artifact.file (#12419). Only accept
    // the sibling WAR if it was produced since the WAR module probe, never a previous build.
    if id.is_some_and(|id| id.trim().starts_with("maven:"))
        && path.extension().is_some_and(|e| e.eq_ignore_ascii_case("jar"))
        && !path.is_dir()
        && let Ok(probe) = fs::metadata(base.join("artifact-project.txt")).and_then(|m| m.modified())
    {
        let war = path.with_extension("war");
        if let Ok(meta) = fs::metadata(&war)
            && meta.is_file()
            && meta.modified().is_ok_and(|time| time >= probe)
        {
            return Some(war);
        }
    }
    Some(path)
}

/// Whether the WAR a Tomcat config deploys is newer than the module's sources, so its
/// "Before launch › Build" task can be skipped (IDEA's up-to-date check). Conservative:
/// a missing WAR or a newer source/build file means it is not current. Besides the WAR
/// module's sources, web resources and build files, the sources and build files of every
/// module in `modules` (project-relative build modules) are inspected: a mapper XML or
/// class in a module the WAR depends on is packaged into it as a JAR.
pub fn artifact_is_current(root: &Path, base: &Path, config: &RunConfig, modules: &[PathBuf]) -> bool {
    let p = &config.extras.params;
    if p.get("deployment").map(String::as_str).unwrap_or("artifact") != "artifact" {
        return true;
    }
    let module = artifact_module_dir(root, config);
    let war = match recorded_artifact(base, config) {
        Some(war) if (war.is_file() && is_war(&war)) || war.is_dir() => war,
        // Deployment uses the matching record. Rebuild it instead of checking an unrelated WAR.
        Some(_) => return false,
        None => match find_built_war(root, Some(&module)) {
            Some(war) => war,
            None => return false,
        },
    };
    let Some(war_time) = newest_mtime_under(&war) else { return false };
    let mut newest = newest_mtime_under(&module.join("src"));
    // Web content packaged from outside `src` (a custom `warSourceDirectory`, `webResources`
    // directories, a custom Gradle web app dir) also lands in the WAR — the running-session
    // sync copies it from these same folders — so a save there must rebuild too (#2685).
    for (dir, _) in web_sources(&module) {
        if let Some(time) = newest_mtime_under(&dir)
            && newest.is_none_or(|cur| time > cur)
        {
            newest = Some(time);
        }
    }
    let other_modules = modules.iter().map(|m| root.join(m));
    for dir in [module.clone(), root.to_path_buf()].into_iter().chain(other_modules) {
        if dir != module
            && let Some(time) = newest_mtime_under(&dir.join("src"))
            && newest.is_none_or(|cur| time > cur)
        {
            newest = Some(time);
        }
        for name in ["pom.xml", "build.gradle", "build.gradle.kts"] {
            if let Ok(time) = fs::metadata(dir.join(name)).and_then(|m| m.modified())
                && newest.is_none_or(|cur| time > cur)
            {
                newest = Some(time);
            }
        }
    }
    newest.is_none_or(|time| time <= war_time)
}

pub fn deployment(root: &Path, base: &Path, config: &RunConfig, resources_only: bool) -> IdeResult<PathBuf> {
    let p = &config.extras.params;
    match p.get("deployment").map(String::as_str).unwrap_or("artifact") {
        "artifact" => {
            // A build run this launch records its archive here. Without one (Before launch ›
            // Build removed, as IDEA allows), reuse the last build's archive, or an archive a
            // build tool already left in the module output, instead of rebuilding.
            let module = artifact_module_dir(root, config);
            let war = match recorded_artifact(base, config) {
                Some(path) if path.is_file() && is_war(&path) => path,
                Some(path) if path.is_dir() => return Ok(path),
                Some(path) => {
                    return Err(invalid(format!("The built WAR artifact does not exist: {}", path.display())));
                }
                None => find_built_war(root, Some(module.as_path())).ok_or_else(|| {
                    invalid("No built WAR artifact found - build the project first, or add 'Build' to Before launch")
                })?,
            };
            let dest = base.join("deployment");
            let entries = explode_files(&war, &dest, resources_only)?;
            record_deployment(base, &module, entries, resources_only)?;
            Ok(dest)
        }
        kind @ ("war" | "directory") => {
            let value = p
                .get("deploymentPath")
                .filter(|v| !v.trim().is_empty())
                .ok_or_else(|| invalid("Choose a WAR file or exploded directory"))?;
            let path = root.join(value);
            let path = ide_core::canonicalize(&path)
                .map_err(|e| invalid(format!("Invalid Tomcat deployment: {} ({e})", path.display())))?;
            if (kind == "war" && (!path.is_file() || !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("war"))))
                || (kind == "directory" && !path.is_dir())
            {
                return Err(invalid(format!("Invalid Tomcat deployment: {}", path.display())));
            }
            Ok(path)
        }
        _ => Err(invalid("Unknown Tomcat deployment type")),
    }
}

pub fn effective_context(config: &RunConfig, doc: &Path) -> String {
    config.extras.params.get("contextPath").filter(|s| !s.is_empty()).cloned().unwrap_or_else(|| {
        let name = config
            .extras
            .params
            .get("artifactName")
            .cloned()
            .unwrap_or_else(|| doc.file_stem().unwrap_or_default().to_string_lossy().into_owned());
        if name == "ROOT" { "/".into() } else { format!("/{name}") }
    })
}

/// Platform-neutral plan; Windows uses the process manager's raw cmd quoting for batch scripts.
pub fn script_command(home: &Path, windows: bool, verb: &str) -> (String, Vec<String>) {
    if windows {
        (format!("\"{}\" {verb}", home.join("bin/catalina.bat").display()), vec![])
    } else {
        ("sh".into(), vec![home.join("bin/catalina.sh").to_string_lossy().into_owned(), verb.into()])
    }
}

/// The memory view finds the debuggee through its attach socket, and has no Windows support;
/// a user's own choice about the attach mechanism wins.
fn wants_attach_listener(opts: &str, windows: bool) -> bool {
    !windows && !opts.contains("StartAttachListener") && !opts.contains("DisableAttachMechanism")
}

fn parse_optional_port(
    params: &std::collections::BTreeMap<String, String>,
    key: &str,
    label: &str,
) -> IdeResult<Option<u16>> {
    let Some(raw) = params.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let port: u16 = raw.parse().map_err(|_| invalid(format!("{label} must be between 1 and 65535")))?;
    if port == 0 {
        return Err(invalid(format!("{label} must be between 1 and 65535")));
    }
    Ok(Some(port))
}

pub fn patch_catalina_properties(props: &str, extra_jars: &[String]) -> String {
    if extra_jars.is_empty() {
        return props.to_owned();
    }
    let suffix: String = extra_jars.iter().map(|j| format!(",\"{}\"", j.replace('\\', "/"))).collect();
    let mut patched = false;
    let mut lines: Vec<String> = props
        .lines()
        .map(|l| {
            if l.trim_start().starts_with("common.loader=") && !l.ends_with('\\') {
                patched = true;
                format!("{l}{suffix}")
            } else {
                l.to_owned()
            }
        })
        .collect();
    if !patched {
        lines.push(format!("common.loader=\"${{catalina.base}}/lib\",\"${{catalina.base}}/lib/*.jar\",\"${{catalina.home}}/lib\",\"${{catalina.home}}/lib/*.jar\"{suffix}"));
    }
    let mut out = lines.join("\n");
    out.push('\n');
    out
}

pub fn prepare(root: &Path, cache: &Path, config: &mut RunConfig) -> IdeResult<Option<String>> {
    // Batch scripts and their environment variables require ordinary Windows paths.
    let home = ide_core::canonicalize(root.join(
        config.extras.params.get("tomcatHome").ok_or_else(|| invalid("Choose a Tomcat installation directory"))?,
    ))?;
    validate_home(&home)?;
    let base = effective_base_dir(root, cache, config)?;
    let source = source_base_dir(root, config)?;
    let port: u16 =
        config.extras.params.get("httpPort").map(String::as_str).unwrap_or("8080").parse().map_err(invalid)?;
    if port == 0 {
        return Err(invalid("HTTP port must be between 1 and 65535"));
    }
    let https = parse_optional_port(&config.extras.params, "httpsPort", "HTTPS port")?;
    let ajp = parse_optional_port(&config.extras.params, "ajpPort", "AJP port")?;
    let shutdown =
        parse_optional_port(&config.extras.params, "shutdownPort", "Shutdown port")?.map_or_else(free_port, Ok)?;
    let jmx = parse_optional_port(&config.extras.params, "jmxPort", "JMX port")?.map_or_else(free_port, Ok)?;
    let secret = format!(
        "OPENIDEA_{}_{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(invalid)?.as_nanos()
    );
    let server = patch_server_xml_with_ports(
        &fs::read_to_string(source.join("conf/server.xml"))?,
        TomcatPorts { http: port, https, ajp, shutdown },
        &secret,
    )?;
    // Build runs before prepare; retain each deployment's archive identity while recreating the runtime.
    let deployments = deployment_configs(config)?;
    let metadata: Vec<_> = deployments
        .iter()
        .map(|d| state_dir(&base, d))
        .flat_map(|dir| ARTIFACT_RECORDS.map(|name| dir.join(name)))
        .filter_map(|path| {
            let bytes = fs::read(&path).ok()?;
            let modified = fs::metadata(&path).and_then(|m| m.modified()).ok();
            Some((path, bytes, modified))
        })
        .collect();
    if base.exists() {
        fs::remove_dir_all(&base)?;
    }
    fs::create_dir_all(&base)?;
    for (path, bytes, modified) in metadata {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        fs::write(&path, bytes)?;
        // Recreating the runtime must not move Maven's pre-package probe past the WAR.
        if path.ends_with("artifact-project.txt")
            && let Some(time) = modified
        {
            fs::OpenOptions::new().write(true).open(path)?.set_modified(time)?;
        }
    }
    copy_tree(&source.join("conf"), &base.join("conf"))?;
    let deploy_apps = config.extras.params.get("deployTomcatApps").is_some_and(|v| v == "true");
    let hosts = base.join("conf/Catalina");
    if !deploy_apps && hosts.is_dir() {
        for host in fs::read_dir(hosts)? {
            let host = host?;
            if host.file_type()?.is_dir() {
                for descriptor in fs::read_dir(host.path())? {
                    let path = descriptor?.path();
                    if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("xml")) {
                        fs::remove_file(path)?;
                    }
                }
            }
        }
    }
    for dir in ["logs", "temp", "work", "webapps", "conf/Catalina/localhost"] {
        fs::create_dir_all(base.join(dir))?;
    }
    if deploy_apps && source.join("webapps").is_dir() {
        copy_tree(&source.join("webapps"), &base.join("webapps"))?;
    }
    let contexts = base.join("conf/Catalina/localhost");
    let debug = config.extras.params.get("tomcatDebug").is_some_and(|v| v == "true");
    let mut deployed = std::collections::HashSet::new();
    for d in &deployments {
        let doc = deployment(root, &state_dir(&base, d), d, false)?;
        let path = effective_context(d, &doc);
        let context = context_name(&path)?;
        if !deployed.insert(context.clone()) {
            return Err(invalid(format!("Two deployments use the application context {path}")));
        }
        let custom_descriptor =
            d.extras.params.get("contextDescriptor").map(|s| s.trim()).filter(|s| !s.is_empty()).map(|s| root.join(s));
        let context_xml_content = deployed_context_xml_with_descriptor(&doc, custom_descriptor.as_deref(), !debug)?;
        fs::write(contexts.join(format!("{context}.xml")), context_xml_content)?;
    }
    let deployed_paths = deployed.iter().map(|name| descriptor_context_path(name)).collect();
    let inline_contexts =
        if deploy_apps { InlineContexts::StripConflicting(&deployed_paths) } else { InlineContexts::StripAll };
    let server = strip_inline_contexts(&server, inline_contexts)?;
    fs::write(base.join("conf/server.xml"), server)?;
    if let Some(jre) = config.extras.params.get("jre").filter(|s| !s.trim().is_empty()) {
        let jre = ide_core::canonicalize(root.join(jre))?;
        config.env.insert("JAVA_HOME".into(), jre.to_string_lossy().into_owned());
        config.env.insert("JRE_HOME".into(), jre.to_string_lossy().into_owned());
    } else if let Some(java) = config.env.get("JAVA_HOME").cloned() {
        config.env.insert("JRE_HOME".into(), java);
    }
    let vm = config.extras.params.get("vmOptions").cloned().unwrap_or_default();
    let mut note = None;
    let mut opts = config.env.get("CATALINA_OPTS").cloned().unwrap_or_default();
    opts.push_str(&format!(" {vm} -Dcom.sun.management.jmxremote.port={jmx} -Dcom.sun.management.jmxremote.rmi.port={jmx} -Dcom.sun.management.jmxremote.host=127.0.0.1 -Djava.rmi.server.hostname=127.0.0.1 -Dcom.sun.management.jmxremote.authenticate=false -Dcom.sun.management.jmxremote.ssl=false"));
    if debug {
        if wants_attach_listener(&opts, cfg!(windows)) {
            opts.push_str(" -XX:+StartAttachListener");
        }
        if config.extras.params.get("enhancedClassRedefinition").is_some_and(|v| v == "true")
            && !opts.contains(crate::java_hotswap::OPTION)
        {
            // catalina starts JRE_HOME's java, set above to the configuration's JRE or the project JDK.
            let java = config.env.get("JRE_HOME").map(|home| Path::new(home).join("bin/java"));
            match crate::java_hotswap::enhanced_redefinition(java.as_deref()) {
                Ok(option) => opts.push_str(&format!(" {option}")),
                Err(reason) => note = Some(reason),
            }
        }
        let jdwp_port = parse_optional_port(&config.extras.params, "debugPort", "Debug port")?.unwrap_or(0);
        opts.push_str(&format!(" -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:{jdwp_port}"));
    }
    config.env.insert("CATALINA_OPTS".into(), opts);
    if let Some(libs) = config.extras.params.get("tomcatLibraries").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let lib_items: Vec<String> = libs.split(';').map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect();
        let joined = lib_items.join(sep);
        if !joined.is_empty() {
            config.env.insert("CLASSPATH".into(), joined);
        }
        let home_lib = home.join("lib");
        let extra_jars: Vec<String> = lib_items.into_iter().filter(|j| !Path::new(j).starts_with(&home_lib)).collect();
        let cat_props_path = base.join("conf/catalina.properties");
        if !extra_jars.is_empty()
            && let Ok(props) = fs::read_to_string(&cat_props_path)
        {
            fs::write(&cat_props_path, patch_catalina_properties(&props, &extra_jars))?;
        }
    }
    if config.extras.params.get("passEnvVars").map(String::as_str) != Some("false") {
        let env_key = if debug { "startupEnvDebug" } else { "startupEnvRun" };
        if let Some(raw_env) = config.extras.params.get(env_key).or_else(|| config.extras.params.get("startupEnv")) {
            for pair in raw_env.split('\n').map(str::trim).filter(|s| !s.is_empty()) {
                if let Some((k, v)) = pair.split_once('=') {
                    let k = k.trim();
                    if !k.is_empty() {
                        config.env.insert(k.to_owned(), v.to_owned());
                    }
                }
            }
        }
    }
    config.env.insert("CATALINA_HOME".into(), home.to_string_lossy().into_owned());
    config.env.insert("CATALINA_BASE".into(), base.to_string_lossy().into_owned());
    let use_custom_start = config.extras.params.get("useDefaultStartup").map(String::as_str) == Some("false");
    if use_custom_start
        && let Some(custom_start) =
            config.extras.params.get("startupScript").map(|s| s.trim()).filter(|s| !s.is_empty())
    {
        let script = root.join(custom_start);
        if cfg!(windows) {
            config.command = format!("\"{}\"", script.display());
            config.args = vec![];
        } else {
            config.command = "sh".into();
            config.args = vec![script.to_string_lossy().into_owned()];
        }
    } else {
        (config.command, config.args) = script_command(&home, cfg!(windows), "run");
    }
    let use_custom_stop = config.extras.params.get("useDefaultShutdown").map(String::as_str) == Some("false");
    config.extras.stop_command = Some(
        if use_custom_stop
            && let Some(custom_stop) =
                config.extras.params.get("shutdownScript").map(|s| s.trim()).filter(|s| !s.is_empty())
        {
            let script = root.join(custom_stop);
            if cfg!(windows) {
                format!("\"{}\"", script.display())
            } else {
                format!("sh '{}'", script.to_string_lossy().replace('\'', "'\\''"))
            }
        } else if cfg!(windows) {
            script_command(&home, true, "stop").0
        } else {
            format!("sh '{}' stop", home.join("bin/catalina.sh").to_string_lossy().replace('\'', "'\\''"))
        },
    );
    config.extras.emulate_terminal = false;
    Ok(note)
}

pub fn update(root: &Path, cache: &Path, config: &RunConfig, mode: &str) -> IdeResult<()> {
    if !matches!(mode, "resources" | "classes" | "redeploy" | "reloadSynced") {
        return Err(invalid("Unknown Tomcat update operation"));
    }
    let base = effective_base_dir(root, cache, config)?;
    for d in deployment_configs(config)? {
        let state = state_dir(&base, &d);
        let doc = if mode == "reloadSynced" {
            // HotSwap declined a structural change. Re-exploding the older WAR would undo the sync.
            let dest = state.join("deployment");
            if !state.join("synced-files.json").is_file() || !dest.join("WEB-INF").is_dir() {
                return Err(invalid("No synced Tomcat deployment to reload"));
            }
            dest
        } else {
            deployment(root, &state, &d, mode == "resources")?
        };
        let context = context_name(&effective_context(&d, &doc))?;
        let file = base.join("conf/Catalina/localhost").join(format!("{context}.xml"));
        if !file.is_file() {
            return Err(invalid("Start this Tomcat configuration before updating it"));
        }
        if matches!(mode, "redeploy" | "reloadSynced") {
            let content = fs::read(&file)?;
            fs::write(file, content)?;
        }
    }
    Ok(())
}

const MAX_LOG_READ_BYTES: u64 = 256 * 1024;

fn matches_log_file(log_kind: &str, file_name: &str) -> bool {
    let lower = file_name.to_ascii_lowercase();
    match log_kind {
        "catalina" => {
            lower == "catalina.log"
                || lower == "catalina.out"
                || (lower.starts_with("catalina.") && lower.ends_with(".log"))
        }
        "localhost" => lower == "localhost.log" || (lower.starts_with("localhost.") && lower.ends_with(".log")),
        _ => false,
    }
}

pub fn read_log(
    root: &Path,
    cache: &Path,
    config: &RunConfig,
    log_kind: &str,
    current_file: Option<&str>,
    offset: u64,
) -> IdeResult<TomcatLogChunk> {
    if !matches!(log_kind, "catalina" | "localhost") {
        return Err(invalid("Unknown Tomcat log type"));
    }
    let logs_dir = effective_base_dir(root, cache, config)?.join("logs");
    if !logs_dir.is_dir() {
        return Ok(TomcatLogChunk { file: None, text: String::new(), next_offset: 0, reset: false });
    }
    let mut candidates: Vec<(std::time::SystemTime, String, PathBuf)> = Vec::new();
    for entry in fs::read_dir(&logs_dir)? {
        let entry = entry?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !matches_log_file(log_kind, name) {
            continue;
        }
        let modified = entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        candidates.push((modified, name.to_owned(), path));
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    let Some((_, _, path)) = candidates.into_iter().next() else {
        return Ok(TomcatLogChunk { file: None, text: String::new(), next_offset: 0, reset: false });
    };
    let file_str = path.to_string_lossy().into_owned();
    let mut file = fs::File::open(&path)?;
    let file_len = file.metadata()?.len();
    let reset = current_file != Some(file_str.as_str()) || offset > file_len;
    let start = if reset { file_len.saturating_sub(MAX_LOG_READ_BYTES) } else { offset };
    file.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::new();
    file.take(MAX_LOG_READ_BYTES).read_to_end(&mut buf)?;
    let next_offset = start + buf.len() as u64;
    Ok(TomcatLogChunk { file: Some(file_str), text: String::from_utf8_lossy(&buf).into_owned(), next_offset, reset })
}

fn resolve_deployment_info(root: &Path, base: &Path, d: &RunConfig, index: usize) -> IdeResult<TomcatDeploymentInfo> {
    let p = &d.extras.params;
    let deployment_kind = p.get("deployment").map(String::as_str).unwrap_or("artifact").to_owned();
    let state = state_dir(base, d);
    let doc_hint = if deployment_kind == "artifact" {
        recorded_artifact(&state, d)
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| state.join("deployment"))
    } else {
        p.get("deploymentPath")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| root.join(s))
            .unwrap_or_else(|| state.join("deployment"))
    };
    let name = p
        .get("artifactName")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| doc_hint.file_name().and_then(|n| n.to_str()).filter(|s| !s.is_empty()).map(ToOwned::to_owned))
        .or_else(|| p.get("artifact").map(|s| s.trim()).filter(|s| !s.is_empty()).map(ToOwned::to_owned))
        .unwrap_or_else(|| d.name.clone());
    let mut context_path = effective_context(d, &doc_hint);
    if context_path.is_empty() {
        context_path = "/".into();
    }
    let descriptor_name = context_name(&context_path)?;
    Ok(TomcatDeploymentInfo {
        index: u32::try_from(index).unwrap_or(u32::MAX),
        name,
        deployment: deployment_kind,
        context_path,
        descriptor_name,
    })
}

/// Describes configured deployments. Runtime state comes from the server process.
pub fn deployment_info(root: &Path, cache: &Path, config: &RunConfig) -> IdeResult<Vec<TomcatDeploymentInfo>> {
    let base = effective_base_dir(root, cache, config)?;
    deployment_configs(config)?.iter().enumerate().map(|(i, d)| resolve_deployment_info(root, &base, d, i)).collect()
}

pub fn deployment_action(
    root: &Path,
    cache: &Path,
    config: &RunConfig,
    deployment_index: u32,
    action: &str,
) -> IdeResult<TomcatDeploymentInfo> {
    if !matches!(action, "deploy" | "redeploy" | "undeploy") {
        return Err(invalid("Unknown Tomcat deployment operation"));
    }
    let base = effective_base_dir(root, cache, config)?;
    let deployments = deployment_configs(config)?;
    let idx = deployment_index as usize;
    let d = deployments.get(idx).ok_or_else(|| invalid("Unknown Tomcat deployment index"))?;
    let contexts = base.join("conf/Catalina/localhost");
    if action == "undeploy" {
        let info = resolve_deployment_info(root, &base, d, idx)?;
        let file = contexts.join(format!("{}.xml", info.descriptor_name));
        if let Err(error) = fs::remove_file(file)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(error.into());
        }
        return Ok(info);
    }
    let doc = deployment(root, &state_dir(&base, d), d, false)?;
    let context_path = effective_context(d, &doc);
    let descriptor_name = context_name(&context_path)?;
    let debug = config.extras.params.get("tomcatDebug").is_some_and(|v| v == "true");
    let custom_descriptor =
        d.extras.params.get("contextDescriptor").map(|s| s.trim()).filter(|s| !s.is_empty()).map(|s| root.join(s));
    let xml = deployed_context_xml_with_descriptor(&doc, custom_descriptor.as_deref(), !debug)?;
    fs::create_dir_all(&contexts)?;
    fs::write(contexts.join(format!("{descriptor_name}.xml")), xml)?;
    resolve_deployment_info(root, &base, d, idx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    fn archive(path: &Path, entries: &[(&str, &str)]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut zip = zip::ZipWriter::new(fs::File::create(path).unwrap());
        for (name, text) in entries {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }
    #[test]
    fn explodes_wars_with_multibyte_path_components() {
        let tmp = tempfile::tempdir().unwrap();
        let war = tmp.path().join("app.war");
        let entries = [
            ("bdms300-front/dist/img/ZC机柜.jpg", "reported case"),
            ("img/A机柜.jpg", "one ASCII byte"),
            ("img/😀.jpg", "four-byte character"),
            ("img/abé.jpg", "two-byte character"),
            ("ZC机柜/index.jsp", "multibyte directory"),
            ("img/普通.jpg", "character boundary"),
        ];
        archive(&war, &entries);
        for resources_only in [false, true] {
            let destination = tmp.path().join(format!("out-{resources_only}"));
            explode(&war, &destination, resources_only).unwrap();
            for (name, text) in entries {
                assert_eq!(fs::read_to_string(destination.join(name)).unwrap(), text, "{name}");
            }
        }
    }

    #[test]
    fn rejects_war_path_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let war = tmp.path().join("app.war");
        archive(&war, &[("../escape.txt", "outside")]);
        assert!(explode(&war, &tmp.path().join("out"), false).is_err());
        assert!(!tmp.path().join("escape.txt").exists());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_war_reserved_device_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let war = tmp.path().join("app.war");
        for name in ["CON.txt", "NUL", "COM1.txt", "LPT¹", "img/aux.jpg"] {
            archive(&war, &[(name, "device")]);
            assert!(explode(&war, &tmp.path().join("out"), false).is_err(), "{name}");
        }
    }

    #[test]
    fn keeps_the_apps_own_context_descriptor() {
        let tmp = tempfile::tempdir().unwrap();
        let app = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<Context path=\"/old\" docBase=\"old\" reloadable=\"false\" antiResourceLocking=\"true\">\n  <!-- JNDI -->\n  <Resource name=\"jdbc/x\" auth=\"Container\" type=\"javax.sql.DataSource\" url=\"jdbc:h2:mem:a;b=&amp;c\"/>\n  <Environment name=\"mode\" value=\"dev\" type=\"java.lang.String\"/>\n</Context>\n";
        let dir = tmp.path().join("web app");
        fs::create_dir_all(dir.join("META-INF")).unwrap();
        fs::write(dir.join("META-INF/context.xml"), app).unwrap();
        let war = tmp.path().join("app.war");
        archive(&war, &[("META-INF/context.xml", app), ("index.jsp", "")]);
        for doc in [&dir, &war] {
            let xml = deployed_context_xml(doc, true);
            let doc_base = escape(&doc.to_string_lossy());
            assert!(
                xml.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<Context antiResourceLocking=\"true\""),
                "{xml}"
            );
            assert!(xml.contains(&format!("docBase=\"{doc_base}\" reloadable=\"true\">")), "{xml}");
            assert!(!xml.contains("/old") && !xml.contains("\"old\"") && !xml.contains("\"false\""), "{xml}");
            assert!(xml.contains("<!-- JNDI -->"));
            assert!(xml.contains("<Resource name=\"jdbc/x\" auth=\"Container\" type=\"javax.sql.DataSource\" url=\"jdbc:h2:mem:a;b=&amp;c\"/>"));
            assert!(xml.contains("<Environment name=\"mode\""));
            assert!(xml.trim_end().ends_with("</Context>"));
        }

        fs::write(dir.join("META-INF/context.xml"), "<Context/>").unwrap();
        let doc_base = escape(&dir.to_string_lossy());
        assert_eq!(
            deployed_context_xml(&dir, false),
            format!("<Context docBase=\"{doc_base}\" reloadable=\"false\"/>")
        );
        // Unreadable or not a context: the IDE's own descriptor, as before.
        for broken in ["<Context><Resource></Context>", "<Server/>", ""] {
            fs::write(dir.join("META-INF/context.xml"), broken).unwrap();
            assert_eq!(deployed_context_xml(&dir, false), context_xml(&dir, false), "{broken}");
        }
        let plain = tmp.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        assert_eq!(deployed_context_xml(&plain, true), context_xml(&plain, true));
        let bare = tmp.path().join("bare.war");
        archive(&bare, &[("index.jsp", "")]);
        assert_eq!(deployed_context_xml(&bare, true), context_xml(&bare, true));
    }
    fn config() -> RunConfig {
        RunConfig {
            id: "local:demo".into(),
            name: "Tomcat".into(),
            kind: "tomcat".into(),
            command: "catalina".into(),
            args: vec!["run".into()],
            cwd: None,
            env: Default::default(),
            detected: false,
            is_test: false,
            debug_adapter: Some("java-debug".into()),
            allow_parallel: false,
            extras: Default::default(),
        }
    }
    /// A successful sync of `reload` with `classes` written to the deployment.
    fn synced(reload: bool, classes: &[&Path]) -> TomcatSyncResult {
        let normalized = |p: &Path| p.to_string_lossy().replace('\\', "/");
        TomcatSyncResult { synced: true, reload, changed_classes: classes.iter().map(|p| normalized(p)).collect() }
    }
    #[test]
    fn validates_home_and_reads_version() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(validate_home(tmp.path()).is_err());
        fs::create_dir_all(tmp.path().join("bin")).unwrap();
        fs::write(tmp.path().join("bin/catalina.bat"), "").unwrap();
        archive(
            &tmp.path().join("lib/catalina.jar"),
            &[("org/apache/catalina/util/ServerInfo.properties", "server.info=Apache Tomcat/10.1.61\n")],
        );
        assert_eq!(validate_home(tmp.path()).unwrap().version, "Apache Tomcat/10.1.61");
    }
    #[test]
    fn patches_ports_without_changing_comments_and_escapes_context() {
        let xml = "<Server port='8005' shutdown='SHUTDOWN'><!-- <Connector port=\"8080\"/> --><Service><Connector port='8080' protocol='HTTP/1.1'/><Connector port='8009' protocol='AJP/1.3'/><Engine name='Catalina'><Host name='localhost'/></Engine></Service></Server>";
        let patched = patch_server_xml(xml, 18080, 18005, "SECRET").unwrap();
        assert!(patched.contains("port=\"18080\""));
        assert!(patched.contains("port=\"18005\""));
        assert!(!patched.contains("port=\"8009\""));
        assert!(patched.contains("<!-- <Connector port=\"8080\"/> -->"));
        assert_eq!(context_name("/").unwrap(), "ROOT");
        assert_eq!(context_name("/a/b").unwrap(), "a#b");
        for path in ["../escape", "/../escape", "/x#y", "/a//b", "/a/"] {
            assert!(context_name(path).is_err());
        }
        assert!(context_xml(Path::new("/tmp/a & b/\"web\""), false).contains("a &amp; b/&quot;web&quot;"));
    }
    #[test]
    fn constructs_platform_commands_without_splitting_paths() {
        let home = if cfg!(windows) { Path::new("C:/some path/tomcat") } else { Path::new("/some path/tomcat") };
        assert_eq!(
            script_command(home, false, "run"),
            ("sh".into(), vec![home.join("bin/catalina.sh").to_string_lossy().into_owned(), "run".into()])
        );
        let (command, args) = script_command(home, true, "run");
        assert_eq!(command, format!("\"{}\" run", home.join("bin/catalina.bat").display()));
        assert!(args.is_empty());
    }
    #[test]
    fn resolves_manual_deployments_and_synchronizes_war_resources() {
        let tmp = tempfile::tempdir().unwrap();
        let war = tmp.path().join("web app.war");
        archive(&war, &[("index.html", "old"), ("WEB-INF/classes/App.class", "class1"), ("removed.txt", "delete")]);
        let base = tmp.path().join("cache");
        fs::create_dir_all(&base).unwrap();
        fs::write(base.join("artifact-path.txt"), war.to_string_lossy().as_bytes()).unwrap();
        let mut c = config();
        let dest = deployment(tmp.path(), &base, &c, false).unwrap();
        archive(&war, &[("index.html", "new"), ("WEB-INF/classes/App.class", "class2")]);
        deployment(tmp.path(), &base, &c, true).unwrap();
        assert_eq!(fs::read_to_string(dest.join("index.html")).unwrap(), "new");
        assert_eq!(fs::read_to_string(dest.join("WEB-INF/classes/App.class")).unwrap(), "class1");
        assert!(!dest.join("removed.txt").exists());
        deployment(tmp.path(), &base, &c, false).unwrap();
        assert_eq!(fs::read_to_string(dest.join("WEB-INF/classes/App.class")).unwrap(), "class2");
        c.extras.params.insert("deployment".into(), "war".into());
        c.extras.params.insert("deploymentPath".into(), "web app.war".into());
        assert_eq!(deployment(tmp.path(), &base, &c, false).unwrap(), ide_core::canonicalize(&war).unwrap());
        fs::create_dir_all(tmp.path().join("WebContent")).unwrap();
        c.extras.params.insert("deployment".into(), "directory".into());
        c.extras.params.insert("deploymentPath".into(), "WebContent".into());
        assert!(deployment(tmp.path(), &base, &c, false).unwrap().ends_with("WebContent"));
    }
    #[test]
    fn cached_sync_respects_packaging_and_deletions_before_the_first_update() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let out = root.join("cache/classes");
        let web = root.join("src/main/webapp");
        for dir in [&base, &out, &web] {
            fs::create_dir_all(dir).unwrap();
        }
        let jsp = web.join("gone.jsp");
        fs::write(&jsp, "gone").unwrap();
        let war = root.join("demo.war");
        archive(&war, &[("gone.jsp", "gone"), ("WEB-INF/web.xml", "generated"), ("WEB-INF/lib/a.jar", "a")]);
        let dep = root.join("a.jar");
        fs::write(&dep, "a").unwrap();
        let other = root.join("b.jar");
        fs::write(&other, "b").unwrap();
        fs::write(base.join("artifact-path.txt"), war.to_string_lossy().as_bytes()).unwrap();
        let dest = deployment(root, &base, &config(), false).unwrap();
        fs::remove_file(jsp).unwrap();
        let sync = |paths: &[PathBuf]| sync_outputs(&base, root, paths, Some(&out), false, &[]).unwrap().synced;
        assert!(sync(&[out.clone(), dep.clone()]));
        assert!(!dest.join("gone.jsp").exists());
        assert!(dest.join("WEB-INF/web.xml").is_file());
        assert!(!sync(std::slice::from_ref(&out)));
        assert!(!sync(&[out.clone(), dep.clone(), other]));
        fs::write(root.join("pom.xml"), "<project><plugin><artifactId>maven-war-plugin</artifactId><configuration><webResources><resource><directory>raw</directory><targetPath>WEB-INF</targetPath><filtering>true</filtering></resource></webResources></configuration></plugin></project>").unwrap();
        fs::create_dir(root.join("raw")).unwrap();
        fs::write(root.join("raw/web.xml"), "${project.version}").unwrap();
        deployment(root, &base, &config(), false).unwrap();
        assert!(!sync(&[out.clone(), dep]));
        assert_eq!(fs::read_to_string(dest.join("WEB-INF/web.xml")).unwrap(), "generated");
    }

    #[test]
    fn updates_the_exploded_deployment_from_module_outputs() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (base, module) = (root.join("base"), root.join("web"));
        let (dest, out, dep) =
            (base.join("deployment"), module.join("target/classes"), root.join("core/target/classes"));
        let webapp = module.join("src/main/webapp");
        for dir in [dest.join("WEB-INF/classes/a"), out.join("a"), webapp.clone(), dep.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        for (path, text) in [
            (dest.join("WEB-INF/classes/a/Same.class"), "same"),
            (dest.join("WEB-INF/classes/a/App.class"), "old"),
            (dest.join("index.jsp"), "old"),
            (out.join("a/Same.class"), "same"),
            (out.join("a/App.class"), "new"),
            (out.join("app.properties"), "new"),
            (webapp.join("index.jsp"), "new"),
        ] {
            fs::write(path, text).unwrap();
        }
        let paths = [out.clone(), dep.clone(), root.join("lib.jar")];
        // Not deployed from the artifact yet.
        assert!(!sync_outputs(&base, &module, &paths, None, false, &[]).unwrap().synced);
        fs::write(base.join("artifact-path.txt"), "web.war").unwrap();
        let same = || fs::metadata(dest.join("WEB-INF/classes/a/Same.class")).unwrap().modified().unwrap();
        let before = same();

        let resources = sync_outputs(&base, &module, &paths, None, true, &[]).unwrap();
        assert_eq!(resources, synced(false, &[]));
        assert_eq!(fs::read_to_string(dest.join("WEB-INF/classes/a/App.class")).unwrap(), "old");
        assert_eq!(fs::read_to_string(dest.join("WEB-INF/classes/app.properties")).unwrap(), "new");
        assert_eq!(fs::read_to_string(dest.join("index.jsp")).unwrap(), "new");

        // Only the class this sync wrote is reported, not the unchanged ones.
        let classes = sync_outputs(&base, &module, &paths, None, false, &[]).unwrap();
        assert_eq!(classes, synced(false, &[&out.join("a/App.class")]));
        assert_eq!(fs::read_to_string(dest.join("WEB-INF/classes/a/App.class")).unwrap(), "new");
        assert_eq!(same(), before);

        // A new class needs a reload too: HotSwap cannot define it and component scanning
        // would not see it until the webapp restarts.
        fs::write(out.join("a/Added.class"), "added").unwrap();
        assert_eq!(
            sync_outputs(&base, &module, &paths, None, false, &[]).unwrap(),
            synced(true, &[&out.join("a/Added.class")])
        );
        assert_eq!(fs::read_to_string(dest.join("WEB-INF/classes/a/Added.class")).unwrap(), "added");
        assert_eq!(sync_outputs(&base, &module, &paths, None, false, &[]).unwrap(), synced(false, &[]));

        // A removed class needs a reload.
        fs::remove_file(out.join("a/Same.class")).unwrap();
        assert_eq!(sync_outputs(&base, &module, &paths, None, false, &[]).unwrap(), synced(true, &[]));
        assert!(!dest.join("WEB-INF/classes/a/Same.class").exists());
        fs::write(out.join("a/Same.class"), "same").unwrap();

        fs::remove_file(out.join("app.properties")).unwrap();
        assert!(sync_outputs(&base, &module, &paths, None, false, &[]).unwrap().synced);
        assert!(!dest.join("WEB-INF/classes/app.properties").exists());
        assert!(dest.join("WEB-INF/classes/a/Same.class").exists());

        // A dependency module compiled since, with no archive mapped for it: rebuild the WAR.
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        fs::File::create(dep.join("Core.class")).unwrap().set_modified(later).unwrap();
        assert!(!sync_outputs(&base, &module, &paths, None, false, &[]).unwrap().synced);
    }

    #[test]
    fn updates_a_dependency_modules_archive_incrementally() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let (module, out, dep) = (root.join("web"), root.join("web/target/classes"), root.join("core/target/classes"));
        let dest = base.join("deployment");
        let jar = dest.join("WEB-INF/lib/core-1.0.jar");
        for dir in [dest.join("WEB-INF/classes"), dest.join("WEB-INF/lib"), out.clone(), dep.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        let write_jar = |entries: &[(&str, &str)]| {
            let mut w = zip::ZipWriter::new(fs::File::create(&jar).unwrap());
            for (name, text) in entries {
                w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut w, text.as_bytes()).unwrap();
            }
            w.finish().unwrap();
        };
        write_jar(&[
            ("META-INF/MANIFEST.MF", "manifest"),
            ("a/Same.class", "same"),
            ("a/Core.class", "old"),
            ("a/Resource.js", "old"),
        ]);
        fs::write(out.join("App.class"), "compiled").unwrap();
        // The exploded WAR carries the module's own classes.
        fs::write(dest.join("WEB-INF/classes/App.class"), "old").unwrap();
        fs::create_dir_all(dep.join("a")).unwrap();
        fs::write(dep.join("a/Same.class"), "same").unwrap();
        fs::write(dep.join("a/Core.class"), "old").unwrap();
        fs::write(dep.join("a/Resource.js"), "old").unwrap();
        fs::write(base.join("artifact-path.txt"), "web.war").unwrap();
        let lib = [LibModule { output: dep.clone(), jar: PathBuf::from("WEB-INF/lib/core-1.0.jar") }];
        let paths = [out.clone(), dep.clone()];
        let entry = |name: &str| {
            let mut archive = zip::ZipArchive::new(std::io::Cursor::new(fs::read(&jar).unwrap())).unwrap();
            let mut text = String::new();
            archive.by_name(name).unwrap().read_to_string(&mut text).unwrap();
            text
        };
        let mtime = || fs::metadata(&jar).unwrap().modified().unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        let touch = |rel: &str, text: &str| {
            fs::write(dep.join(rel), text).unwrap();
            fs::OpenOptions::new().write(true).open(dep.join(rel)).unwrap().set_modified(later).unwrap();
        };

        // Nothing in the dependency changed since the deployment was exploded; only the WAR
        // module's own class is written to the deployment.
        let first = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(first, synced(false, &[&out.join("App.class")]));
        assert_eq!(entry("a/Core.class"), "old");
        // The WAR module's own output is still synced.
        assert_eq!(fs::read_to_string(dest.join("WEB-INF/classes/App.class")).unwrap(), "compiled");

        // A changed class patches its entry; unchanged entries and metadata stay.
        touch("a/Core.class", "new");
        let patched = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(patched, synced(false, &[&dep.join("a/Core.class")]));
        assert_eq!(entry("a/Core.class"), "new");
        assert_eq!(entry("a/Same.class"), "same");
        assert_eq!(entry("a/Resource.js"), "old");
        assert_eq!(entry("META-INF/MANIFEST.MF"), "manifest");

        // Nothing changed: the archive keeps its timestamp so Tomcat does not reload.
        let before = mtime();
        let again = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(again, synced(false, &[]));
        assert_eq!(mtime(), before);

        // A resources-only update leaves the classes alone. A changed resource is written to
        // WEB-INF/classes, which the webapp class loader reads before the archive, so the
        // running webapp picks it up without a reload.
        touch("a/Core.class", "newer");
        touch("a/Resource.js", "new");
        let resources = sync_outputs(&base, &module, &paths, None, true, &lib).unwrap();
        assert_eq!(resources, synced(false, &[]));
        assert_eq!(entry("a/Resource.js"), "old");
        assert_eq!(fs::read_to_string(dest.join("WEB-INF/classes/a/Resource.js")).unwrap(), "new");
        assert_eq!(entry("a/Core.class"), "new");

        // The class update replaces the class without needing a reload.
        let classes = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(classes, synced(false, &[&dep.join("a/Core.class")]));
        assert_eq!(entry("a/Core.class"), "newer");

        // A resource changed during a classes update shadows its archive entry the same way.
        touch("a/Resource.js", "newest");
        let resource = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(resource, synced(false, &[]));
        assert_eq!(entry("a/Resource.js"), "old");
        assert_eq!(fs::read_to_string(dest.join("WEB-INF/classes/a/Resource.js")).unwrap(), "newest");

        // A resource reverted to the archived content drops its shadow file.
        fs::write(dep.join("a/Resource.js"), "old").unwrap();
        fs::OpenOptions::new().write(true).open(dep.join("a/Resource.js")).unwrap().set_modified(later).unwrap();
        let reverted = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(reverted, synced(false, &[]));
        assert!(!dest.join("WEB-INF/classes/a/Resource.js").exists());

        // A new class cannot be HotSwapped: the caller reloads the webapp.
        touch("a/Added.class", "added");
        let added = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(added, synced(true, &[&dep.join("a/Added.class")]));
        assert_eq!(entry("a/Added.class"), "added");

        // A removed class needs a reload too, and its entry leaves the archive.
        fs::remove_file(dep.join("a/Added.class")).unwrap();
        let removed = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(removed, synced(true, &[]));
        assert!(zip::ZipArchive::new(fs::File::open(&jar).unwrap()).unwrap().by_name("a/Added.class").is_err());
        assert_eq!(entry("META-INF/MANIFEST.MF"), "manifest");

        // A removed resource leaves the archive and takes its shadow file with it.
        fs::remove_file(dep.join("a/Resource.js")).unwrap();
        let gone = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(gone, synced(true, &[]));
        assert!(zip::ZipArchive::new(fs::File::open(&jar).unwrap()).unwrap().by_name("a/Resource.js").is_err());
        assert!(!dest.join("WEB-INF/classes/a/Resource.js").exists());

        // A mapped archive that does not exist falls back to the WAR rebuild.
        let missing = [LibModule { output: dep.clone(), jar: PathBuf::from("WEB-INF/lib/other.jar") }];
        touch("a/Core.class", "newest");
        assert!(!sync_outputs(&base, &module, &paths, None, false, &missing).unwrap().synced);
    }
    #[test]
    fn resource_shadows_survive_later_updates() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let (module, out, dep) = (root.join("web"), root.join("web/target/classes"), root.join("core/target/classes"));
        let dest = base.join("deployment");
        let jar = dest.join("WEB-INF/lib/core-1.0.jar");
        for dir in [dest.join("WEB-INF/classes"), dest.join("WEB-INF/lib"), out.clone(), dep.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        let mut w = zip::ZipWriter::new(fs::File::create(&jar).unwrap());
        for (name, text) in [("a/Core.class", "old"), ("a/Resource.js", "old")] {
            w.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(&mut w, text.as_bytes()).unwrap();
        }
        w.finish().unwrap();
        fs::write(out.join("App.class"), "compiled").unwrap();
        fs::create_dir_all(dep.join("a")).unwrap();
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        let write_at = |rel: &str, text: &str, at: std::time::SystemTime| {
            let path = dep.join(rel);
            fs::write(&path, text).unwrap();
            fs::OpenOptions::new().write(true).open(&path).unwrap().set_modified(at).unwrap();
        };
        write_at("a/Core.class", "old", past);
        write_at("a/Resource.js", "old", past);
        fs::write(base.join("artifact-path.txt"), "web.war").unwrap();
        let lib = [LibModule { output: dep.clone(), jar: PathBuf::from("WEB-INF/lib/core-1.0.jar") }];
        let paths = [out.clone(), dep.clone()];
        let shadow = dest.join("WEB-INF/classes/a/Resource.js");
        assert!(sync_outputs(&base, &module, &paths, None, false, &lib).unwrap().synced);
        // A changed resource is shadowed in WEB-INF/classes, not patched into the archive.
        let soon = std::time::SystemTime::now() + std::time::Duration::from_secs(30);
        write_at("a/Resource.js", "new", soon);
        let changed = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(changed, synced(false, &[]));
        assert_eq!(fs::read_to_string(&shadow).unwrap(), "new");
        // Tomcat doesn't serve `META-INF/resources` from WEB-INF/classes: that one goes into the archive.
        fs::create_dir_all(dep.join("META-INF/resources")).unwrap();
        write_at("META-INF/resources/app.js", "served", soon);
        assert!(sync_outputs(&base, &module, &paths, None, false, &lib).unwrap().reload);
        assert!(!dest.join("WEB-INF/classes/META-INF").exists());
        let mut archive = zip::ZipArchive::new(fs::File::open(&jar).unwrap()).unwrap();
        assert!(archive.by_name("META-INF/resources/app.js").is_ok());
        drop(archive);
        write_at("META-INF/resources/app.js", "served", past);
        // Nothing is newer than the manifest: the shadow must stay, or the webapp falls back to
        // the archive's old copy.
        write_at("a/Resource.js", "new", past);
        let unchanged = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(unchanged, synced(false, &[]));
        assert_eq!(fs::read_to_string(&shadow).unwrap(), "new");
        // An update of another file in the module keeps the shadow too.
        write_at("a/Core.class", "newer", soon);
        let classes = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(classes, synced(false, &[&dep.join("a/Core.class")]));
        assert_eq!(fs::read_to_string(&shadow).unwrap(), "new");
    }
    #[test]
    fn stale_shadow_is_removed_when_a_resource_reverts_without_a_newer_timestamp() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let (module, out, dep) = (root.join("web"), root.join("web/target/classes"), root.join("core/target/classes"));
        let dest = base.join("deployment");
        let jar = dest.join("WEB-INF/lib/core-1.0.jar");
        for dir in [dest.join("WEB-INF/classes"), dest.join("WEB-INF/lib"), out.clone(), dep.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        let mut w = zip::ZipWriter::new(fs::File::create(&jar).unwrap());
        for (name, text) in [("a/Core.class", "old"), ("a/Resource.js", "old")] {
            w.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(&mut w, text.as_bytes()).unwrap();
        }
        w.finish().unwrap();
        fs::write(out.join("App.class"), "compiled").unwrap();
        fs::create_dir_all(dep.join("a")).unwrap();
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        let write_at = |rel: &str, text: &str, at: std::time::SystemTime| {
            let path = dep.join(rel);
            fs::write(&path, text).unwrap();
            fs::OpenOptions::new().write(true).open(&path).unwrap().set_modified(at).unwrap();
        };
        write_at("a/Core.class", "old", past);
        write_at("a/Resource.js", "old", past);
        fs::write(base.join("artifact-path.txt"), "web.war").unwrap();
        let lib = [LibModule { output: dep.clone(), jar: PathBuf::from("WEB-INF/lib/core-1.0.jar") }];
        let paths = [out.clone(), dep.clone()];
        let shadow = dest.join("WEB-INF/classes/a/Resource.js");
        assert!(sync_outputs(&base, &module, &paths, None, false, &lib).unwrap().synced);
        let soon = std::time::SystemTime::now() + std::time::Duration::from_secs(30);
        write_at("a/Resource.js", "new", soon);
        assert_eq!(sync_outputs(&base, &module, &paths, None, false, &lib).unwrap(), synced(false, &[]));
        assert_eq!(fs::read_to_string(&shadow).unwrap(), "new");
        // The module goes back to the archive's content, but its timestamp is older than the
        // manifest (e.g. a checkout or restore that kept the old time): the shadow is stale.
        write_at("a/Resource.js", "old", past);
        let reverted = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(reverted, synced(false, &[]));
        assert!(!shadow.exists());
    }
    #[test]
    fn patching_a_dependency_archive_keeps_directory_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let (module, out, dep) = (root.join("web"), root.join("web/target/classes"), root.join("core/target/classes"));
        let dest = base.join("deployment");
        let jar = dest.join("WEB-INF/lib/core-1.0.jar");
        for dir in [dest.join("WEB-INF/classes"), dest.join("WEB-INF/lib"), out.clone(), dep.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        let mut w = zip::ZipWriter::new(fs::File::create(&jar).unwrap());
        for dir in ["a/", "spring/"] {
            w.add_directory(dir, zip::write::SimpleFileOptions::default()).unwrap();
        }
        for (name, text) in [("a/Core.class", "old"), ("spring/spring-app.xml", "<beans/>")] {
            w.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(&mut w, text.as_bytes()).unwrap();
        }
        w.finish().unwrap();
        fs::write(out.join("App.class"), "compiled").unwrap();
        fs::create_dir_all(dep.join("a")).unwrap();
        let class = dep.join("a/Core.class");
        fs::write(&class, "old").unwrap();
        fs::write(base.join("artifact-path.txt"), "web.war").unwrap();
        let modules = [LibModule { output: dep.clone(), jar: PathBuf::from("WEB-INF/lib/core-1.0.jar") }];
        let paths = [out.clone(), dep.clone()];
        assert!(sync_outputs(&base, &module, &paths, None, false, &modules).unwrap().synced);
        let soon = std::time::SystemTime::now() + std::time::Duration::from_secs(30);
        fs::write(&class, "new").unwrap();
        fs::OpenOptions::new().write(true).open(&class).unwrap().set_modified(soon).unwrap();
        let second = sync_outputs(&base, &module, &paths, None, false, &modules).unwrap();
        assert_eq!(second, synced(false, &[&class]));
        // Spring's classpath*: scanner locates jar resources through directory entries.
        let mut archive = zip::ZipArchive::new(fs::File::open(&jar).unwrap()).unwrap();
        assert!(archive.by_name("a/").unwrap().is_dir());
        assert!(archive.by_name("spring/").unwrap().is_dir());
        let mut text = String::new();
        archive.by_name("a/Core.class").unwrap().read_to_string(&mut text).unwrap();
        assert_eq!(text, "new");
        let mut xml = String::new();
        archive.by_name("spring/spring-app.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert_eq!(xml, "<beans/>");
    }
    #[test]
    fn scanned_classpath_resources_patch_the_archive_with_a_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let (module, out, dep) = (root.join("web"), root.join("web/target/classes"), root.join("core/target/classes"));
        let dest = base.join("deployment");
        let jar = dest.join("WEB-INF/lib/core-1.0.jar");
        for dir in [dest.join("WEB-INF/classes"), dest.join("WEB-INF/lib"), out.clone(), dep.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        let resources = [("spring/spring-app.xml", "<beans/>"), ("a/messages.properties", "greeting=old")];
        let mut w = zip::ZipWriter::new(fs::File::create(&jar).unwrap());
        for (name, text) in resources {
            w.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(&mut w, text.as_bytes()).unwrap();
        }
        w.finish().unwrap();
        fs::write(out.join("App.class"), "compiled").unwrap();
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        for (name, text) in resources {
            let path = dep.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, text).unwrap();
            fs::OpenOptions::new().write(true).open(&path).unwrap().set_modified(past).unwrap();
        }
        fs::write(base.join("artifact-path.txt"), "web.war").unwrap();
        let lib = [LibModule { output: dep.clone(), jar: PathBuf::from("WEB-INF/lib/core-1.0.jar") }];
        let paths = [out.clone(), dep.clone()];
        assert!(sync_outputs(&base, &module, &paths, None, false, &lib).unwrap().synced);
        let soon = std::time::SystemTime::now() + std::time::Duration::from_secs(30);
        for (name, text) in [("spring/spring-app.xml", "<beans>new</beans>"), ("a/messages.properties", "greeting=new")]
        {
            let path = dep.join(name);
            fs::write(&path, text).unwrap();
            fs::OpenOptions::new().write(true).open(&path).unwrap().set_modified(soon).unwrap();
        }
        // A classpath*-scanned resource is patched into the archive and reloads the webapp: a
        // WEB-INF/classes shadow would be found alongside the archive's old copy.
        let result = sync_outputs(&base, &module, &paths, None, false, &lib).unwrap();
        assert_eq!(result, synced(true, &[]));
        let mut archive = zip::ZipArchive::new(fs::File::open(&jar).unwrap()).unwrap();
        let mut xml = String::new();
        archive.by_name("spring/spring-app.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert_eq!(xml, "<beans>new</beans>");
        let mut props = String::new();
        archive.by_name("a/messages.properties").unwrap().read_to_string(&mut props).unwrap();
        assert_eq!(props, "greeting=new");
        assert!(!dest.join("WEB-INF/classes/spring/spring-app.xml").exists());
        assert!(!dest.join("WEB-INF/classes/a/messages.properties").exists());
    }
    #[test]
    fn shared_resource_names_patch_the_archive_with_a_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let (module, out, dep) = (root.join("web"), root.join("web/target/classes"), root.join("core/target/classes"));
        let dest = base.join("deployment");
        let lib = dest.join("WEB-INF/lib");
        for dir in [dest.join("WEB-INF/classes"), lib.clone(), out.clone(), dep.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        let write_jar = |path: &Path, entries: &[(&str, &str)]| {
            let mut w = zip::ZipWriter::new(fs::File::create(path).unwrap());
            for (name, text) in entries {
                w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut w, text.as_bytes()).unwrap();
            }
            w.finish().unwrap();
        };
        write_jar(&lib.join("core-1.0.jar"), &[("a/Resource.js", "old")]);
        write_jar(&lib.join("other-1.0.jar"), &[("a/Resource.js", "other")]);
        fs::write(out.join("App.class"), "compiled").unwrap();
        fs::create_dir_all(dep.join("a")).unwrap();
        let resource = dep.join("a/Resource.js");
        fs::write(&resource, "new").unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        fs::OpenOptions::new().write(true).open(&resource).unwrap().set_modified(later).unwrap();
        fs::write(base.join("artifact-path.txt"), "web.war").unwrap();
        let modules = [LibModule { output: dep.clone(), jar: PathBuf::from("WEB-INF/lib/core-1.0.jar") }];
        let paths = [out.clone(), dep.clone()];
        let result = sync_outputs(&base, &module, &paths, None, false, &modules).unwrap();
        assert_eq!(result, synced(true, &[&out.join("App.class")]));
        // A shadow would override other-1.0.jar as well: the archive keeps the resource instead.
        let mut archive = zip::ZipArchive::new(fs::File::open(lib.join("core-1.0.jar")).unwrap()).unwrap();
        let mut text = String::new();
        archive.by_name("a/Resource.js").unwrap().read_to_string(&mut text).unwrap();
        assert_eq!(text, "new");
        assert!(!dest.join("WEB-INF/classes/a/Resource.js").exists());
    }
    #[test]
    fn a_dependency_archive_follows_every_kind_of_change() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let (module, out) = (root.join("web"), root.join("web/target/classes"));
        let (java, kotlin) = (root.join("core/java"), root.join("core/kotlin"));
        let jar = base.join("deployment/WEB-INF/lib/core.jar");
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        let put = |path: &Path, text: &str, old: bool| {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
            if old {
                fs::OpenOptions::new().write(true).open(path).unwrap().set_modified(past).unwrap();
            }
        };
        let pack = |entries: &[&str]| {
            fs::create_dir_all(jar.parent().unwrap()).unwrap();
            let mut w = zip::ZipWriter::new(fs::File::create(&jar).unwrap());
            for name in entries {
                w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut w, b"old").unwrap();
            }
            w.finish().unwrap();
        };
        let entry = |name: &str| {
            let mut archive = zip::ZipArchive::new(fs::File::open(&jar).unwrap()).unwrap();
            let mut text = String::new();
            archive.by_name(name).ok()?.read_to_string(&mut text).unwrap();
            Some(text)
        };
        put(&out.join("App.class"), "app", true);
        // The exploded WAR carries the module's own classes.
        put(&base.join("deployment/WEB-INF/classes/App.class"), "app", true);
        for name in ["A.class", "B.class", "local.properties"] {
            put(&java.join(name), "old", true);
        }
        put(&kotlin.join("K.class"), "old", true);
        // The build leaves `local.properties` out of the archive.
        pack(&["A.class", "B.class", "K.class"]);
        let libs = [&java, &kotlin].map(|dir| LibModule { output: dir.clone(), jar: "WEB-INF/lib/core.jar".into() });
        let paths = [out.clone(), java.clone(), kotlin.clone()];
        let sync = |resources_only| {
            // Whatever is written next is newer than this update.
            let result = sync_outputs(&base, &module, &paths, None, resources_only, &libs).unwrap();
            if let Ok(file) = fs::OpenOptions::new().write(true).open(base.join("synced-files.json")) {
                file.set_modified(past + std::time::Duration::from_secs(60)).unwrap();
            }
            (result.synced, result.reload)
        };
        let deploy = || {
            let _ = fs::remove_file(base.join("synced-files.json"));
            put(&base.join("artifact-path.txt"), "web.war", true);
        };
        deploy();
        assert_eq!(sync(false), (true, false));

        // Each output keeps its own classes; the file the build left out stays out.
        put(&java.join("A.class"), "new", false);
        assert_eq!(sync(false), (true, false));
        assert_eq!((entry("A.class"), entry("K.class")), (Some("new".into()), Some("old".into())));
        assert_eq!(entry("local.properties"), None);

        // A resources-only update leaves a class for the next class update.
        put(&java.join("A.class"), "newer", true);
        put(&kotlin.join("K.class"), "newer", false);
        assert_eq!(sync(true), (true, false));
        assert_eq!(entry("K.class").as_deref(), Some("old"));
        put(&kotlin.join("K.class"), "newer", true);
        assert_eq!(sync(false), (true, false));
        assert_eq!((entry("A.class"), entry("K.class")), (Some("newer".into()), Some("newer".into())));

        // A deleted class is noticed although no other file changed.
        fs::remove_file(java.join("B.class")).unwrap();
        assert_eq!(sync(false), (true, true));
        assert_eq!(entry("B.class"), None);

        // After a new deployment nothing tells a deleted class from another library's: rebuild.
        pack(&["A.class", "B.class", "K.class"]);
        deploy();
        put(&java.join("A.class"), "newest", false);
        assert_eq!(sync(false), (false, false));
        assert_eq!(entry("A.class").as_deref(), Some("old"));
    }
    #[test]
    fn first_update_ignores_generated_marker_classes_in_archives() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let (module, out, dep) = (root.join("web"), root.join("web/target/classes"), root.join("core/target/classes"));
        let dest = base.join("deployment");
        let jar = dest.join("WEB-INF/lib/core-1.0.jar");
        for dir in [dest.join("WEB-INF/classes"), dest.join("WEB-INF/lib"), out.clone(), dep.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        let write_jar = |entries: &[(&str, &str)]| {
            let mut w = zip::ZipWriter::new(fs::File::create(&jar).unwrap());
            for (name, text) in entries {
                w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut w, text.as_bytes()).unwrap();
            }
            w.finish().unwrap();
        };
        write_jar(&[
            ("a/Core.class", "old"),
            ("a/package-info.class", "generated"),
            ("module-info.class", "generated"),
        ]);
        fs::write(out.join("App.class"), "compiled").unwrap();
        // The exploded WAR carries the module's own classes.
        fs::write(dest.join("WEB-INF/classes/App.class"), "old").unwrap();
        fs::create_dir_all(dep.join("a")).unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        fs::write(dep.join("a/Core.class"), "new").unwrap();
        fs::OpenOptions::new().write(true).open(dep.join("a/Core.class")).unwrap().set_modified(later).unwrap();
        fs::write(base.join("artifact-path.txt"), "web.war").unwrap();
        let lib = [LibModule { output: dep.clone(), jar: PathBuf::from("WEB-INF/lib/core-1.0.jar") }];
        let result = sync_outputs(&base, &module, &[out.clone(), dep.clone()], None, false, &lib).unwrap();
        assert_eq!(result, synced(false, &[&dep.join("a/Core.class"), &out.join("App.class")]));
        let mut archive = zip::ZipArchive::new(fs::File::open(&jar).unwrap()).unwrap();
        let mut text = String::new();
        archive.by_name("a/Core.class").unwrap().read_to_string(&mut text).unwrap();
        assert_eq!(text, "new");
        assert!(archive.by_name("a/package-info.class").is_ok());
        assert!(archive.by_name("module-info.class").is_ok());
    }

    #[test]
    fn first_update_rebuilds_when_the_archive_has_a_deleted_class() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let (module, out, dep) = (root.join("web"), root.join("web/target/classes"), root.join("core/target/classes"));
        let dest = base.join("deployment");
        let jar = dest.join("WEB-INF/lib/core-1.0.jar");
        for dir in [dest.join("WEB-INF/classes"), dest.join("WEB-INF/lib"), out.clone(), dep.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        let mut w = zip::ZipWriter::new(fs::File::create(&jar).unwrap());
        for name in ["a/Core.class", "a/Gone.class"] {
            w.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(&mut w, b"old").unwrap();
        }
        w.finish().unwrap();
        fs::write(out.join("App.class"), "compiled").unwrap();
        fs::create_dir_all(dep.join("a")).unwrap();
        fs::write(dep.join("a/Core.class"), "old").unwrap();
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        for path in [dep.join("a/Core.class"), out.join("App.class")] {
            fs::OpenOptions::new().write(true).open(&path).unwrap().set_modified(past).unwrap();
        }
        fs::write(base.join("artifact-path.txt"), "web.war").unwrap();
        let lib = [LibModule { output: dep.clone(), jar: PathBuf::from("WEB-INF/lib/core-1.0.jar") }];
        // Nothing is newer than the deployment, but the archive has a class the module deleted.
        assert!(!sync_outputs(&base, &module, &[out.clone(), dep.clone()], None, false, &lib).unwrap().synced);
    }

    #[test]
    fn refreshed_dependency_jar_timestamps_without_content_changes_still_sync() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let out = root.join("cache/classes");
        for dir in [&base, &out, &root.join("src/main/webapp")] {
            fs::create_dir_all(dir).unwrap();
        }
        let dep = root.join("repo/core-1.0.jar");
        fs::create_dir_all(dep.parent().unwrap()).unwrap();
        fs::write(&dep, "jar bytes").unwrap();
        let war = root.join("demo.war");
        archive(&war, &[("WEB-INF/web.xml", "generated"), ("WEB-INF/lib/core-1.0.jar", "jar bytes")]);
        fs::write(base.join("artifact-path.txt"), war.to_string_lossy().as_bytes()).unwrap();
        deployment(root, &base, &config(), false).unwrap();
        let paths = [out.clone(), dep.clone()];
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        // Maven's purge-local-repository re-resolves the dependency: new timestamp, same bytes.
        fs::OpenOptions::new().write(true).open(&dep).unwrap().set_modified(later).unwrap();
        let first = sync_outputs(&base, root, &paths, Some(&out), false, &[]).unwrap();
        assert_eq!(first, synced(false, &[]));
        // A later refresh of the timestamp is still not a change.
        let later2 = later + std::time::Duration::from_secs(60);
        fs::OpenOptions::new().write(true).open(&dep).unwrap().set_modified(later2).unwrap();
        assert!(sync_outputs(&base, root, &paths, Some(&out), false, &[]).unwrap().synced);
        // A real content change still forces the WAR rebuild.
        fs::write(&dep, "new jar bytes").unwrap();
        fs::OpenOptions::new().write(true).open(&dep).unwrap().set_modified(later2).unwrap();
        assert!(!sync_outputs(&base, root, &paths, Some(&out), false, &[]).unwrap().synced);
    }

    #[test]
    fn first_update_matches_a_renamed_dependency_jar() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("base");
        let out = root.join("cache/classes");
        for dir in [&base, &out, &root.join("src/main/webapp")] {
            fs::create_dir_all(dir).unwrap();
        }
        let dep = root.join("repo/core-1.0-SNAPSHOT.jar");
        fs::create_dir_all(dep.parent().unwrap()).unwrap();
        fs::write(&dep, "jar bytes").unwrap();
        let war = root.join("demo.war");
        archive(
            &war,
            &[("WEB-INF/web.xml", "generated"), ("WEB-INF/lib/core-1.0-20261216.042127-323.jar", "jar bytes")],
        );
        fs::write(base.join("artifact-path.txt"), war.to_string_lossy().as_bytes()).unwrap();
        deployment(root, &base, &config(), false).unwrap();
        let paths = [out.clone(), dep.clone()];
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        // A build tool re-resolves the dependency under its classpath name while the deployment
        // holds the name the WAR packaged it under (e.g. a timestamped SNAPSHOT).
        fs::OpenOptions::new().write(true).open(&dep).unwrap().set_modified(later).unwrap();
        assert_eq!(sync_outputs(&base, root, &paths, Some(&out), false, &[]).unwrap(), synced(false, &[]));
        // A different SNAPSHOT build still forces the WAR rebuild.
        fs::write(&dep, "new jar bytes").unwrap();
        fs::OpenOptions::new().write(true).open(&dep).unwrap().set_modified(later).unwrap();
        assert!(!sync_outputs(&base, root, &paths, Some(&out), false, &[]).unwrap().synced);
    }

    #[test]
    fn web_sources_follow_the_war_plugin_and_gradle_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let module = tmp.path();
        let rel = |sources: Vec<(PathBuf, PathBuf)>| -> Vec<(String, String)> {
            sources
                .into_iter()
                .map(|(d, t)| {
                    let d = d.strip_prefix(module).unwrap().to_string_lossy().replace('\\', "/");
                    (d, t.to_string_lossy().into_owned())
                })
                .collect()
        };
        assert_eq!(rel(web_sources(module)), [("src/main/webapp".to_owned(), String::new())]);

        // An Eclipse-style layout: the JSPs come in through webResources.
        fs::write(
            module.join("pom.xml"),
            r#"<project><build><plugins>
              <plugin><artifactId>maven-compiler-plugin</artifactId></plugin>
              <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-war-plugin</artifactId>
                <configuration>
                  <warSourceDirectory>${basedir}/web</warSourceDirectory>
                  <webResources>
                    <resource><directory>WebContent</directory><includes><include>**/*</include></includes></resource>
                    <resource><directory>extra</directory><targetPath>static</targetPath></resource>
                  </webResources>
                </configuration>
              </plugin>
            </plugins></build></project>"#,
        )
        .unwrap();
        assert_eq!(
            rel(web_sources(module)),
            [
                ("web".to_owned(), String::new()),
                ("WebContent".to_owned(), String::new()),
                ("extra".to_owned(), "static".to_owned())
            ]
        );

        fs::remove_file(module.join("pom.xml")).unwrap();
        fs::write(
            module.join("build.gradle"),
            "plugins { id 'war' }\n// webAppDirName = 'old'\nwebAppDirName = 'WebContent'\n",
        )
        .unwrap();
        assert_eq!(rel(web_sources(module)), [("WebContent".to_owned(), String::new())]);
    }

    #[test]
    fn updates_web_resources_outside_src_main_webapp() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (base, module) = (root.join("base"), root.join("web"));
        let (dest, out) = (base.join("deployment"), module.join("target/classes"));
        for dir in [dest.join("WEB-INF/classes"), out.clone(), module.join("WebContent/jsp")] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(
            module.join("pom.xml"),
            "<project><plugin><artifactId>maven-war-plugin</artifactId><configuration><webResources>\
             <resource><directory>WebContent</directory></resource></webResources></configuration></plugin></project>",
        )
        .unwrap();
        fs::write(dest.join("index.jsp"), "old").unwrap();
        fs::write(module.join("WebContent/jsp/list.jsp"), "new").unwrap();
        fs::write(base.join("artifact-path.txt"), "web.war").unwrap();

        assert!(sync_outputs(&base, &module, std::slice::from_ref(&out), None, true, &[]).unwrap().synced);
        assert_eq!(fs::read_to_string(dest.join("jsp/list.jsp")).unwrap(), "new");
        // Files the WAR brought that no source here maps to stay.
        assert_eq!(fs::read_to_string(dest.join("index.jsp")).unwrap(), "old");
    }

    #[test]
    fn deployment_errors_identify_the_checked_path() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("cache");
        fs::create_dir_all(&base).unwrap();
        for path in ["missing.war", r"C:\工作\timesheet\target\timesheet.war", r"\\server\share\timesheet.war"] {
            fs::write(base.join("artifact-path.txt"), format!("{path}\r\n")).unwrap();
            let error = deployment(tmp.path(), &base, &config(), false).unwrap_err().to_string();
            assert!(error.contains(path), "{error}");
        }
        for kind in ["war", "directory"] {
            let mut c = config();
            c.extras.params.insert("deployment".into(), kind.into());
            c.extras.params.insert("deploymentPath".into(), "missing".into());
            let error = deployment(tmp.path(), &base, &c, false).unwrap_err().to_string();
            assert!(error.contains(&tmp.path().join("missing").display().to_string()), "{error}");
            c.extras.params.insert("deploymentPath".into(), "cache".into());
            if kind == "war" {
                assert!(deployment(tmp.path(), &base, &c, false).unwrap_err().to_string().contains("cache"));
            }
        }
    }
    #[test]
    fn reuses_a_built_war_when_no_build_ran() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module = root.join("web");
        fs::create_dir_all(module.join("target")).unwrap();
        let war = module.join("target/app.war");
        archive(&war, &[("index.html", "built")]);
        let base = root.join("cache");
        fs::create_dir_all(&base).unwrap();
        let mut c = config();
        c.cwd = Some(ide_core::IpcPath(PathBuf::from("web")));
        c.extras.params.insert("artifact".into(), "maven:web/pom.xml".into());
        // No artifact-path.txt / artifact-id.txt: it was never built through Tomcat.
        let dest = deployment(root, &base, &c, false).unwrap();
        assert_eq!(fs::read_to_string(dest.join("index.html")).unwrap(), "built");
    }

    #[test]
    fn reports_a_missing_artifact_when_nothing_was_built() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("cache");
        fs::create_dir_all(&base).unwrap();
        let error = deployment(tmp.path(), &base, &config(), false).unwrap_err().to_string();
        assert!(error.contains("No built WAR artifact found"), "{error}");
    }

    #[test]
    fn skips_the_build_when_the_built_war_is_current() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module = root.join("web");
        fs::create_dir_all(module.join("src/main/java")).unwrap();
        fs::create_dir_all(module.join("target")).unwrap();
        fs::write(module.join("pom.xml"), "<project/>").unwrap();
        let source = module.join("src/main/java/App.java");
        fs::write(&source, "class App {}").unwrap();
        let war = module.join("target/app.war");
        archive(&war, &[("index.html", "built")]);
        let base = root.join("cache");
        fs::create_dir_all(&base).unwrap();
        let mut c = config();
        c.cwd = Some(ide_core::IpcPath(PathBuf::from("web")));
        c.extras.params.insert("artifact".into(), "maven:web/pom.xml".into());
        // The WAR was packed after the source was written.
        assert!(artifact_is_current(root, &base, &c, &[]));
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&source, "class App { int changed; }").unwrap();
        assert!(!artifact_is_current(root, &base, &c, &[]));
    }

    #[test]
    fn deploys_the_matching_war_when_maven_reports_a_jar_after_packaging() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let base = root.join("cache");
        fs::create_dir(&base).unwrap();
        let mut c = config();
        c.extras.params.insert("artifact".into(), "maven:web/pom.xml".into());
        fs::write(base.join("artifact-id.txt"), "maven:web/pom.xml").unwrap();
        let probe = base.join("artifact-project.txt");
        fs::write(&probe, "test:web:war:1").unwrap();
        let war = root.join("web/custom output/web-1.war");
        archive(&war, &[("index.html", "web")]);
        let jar = war.with_extension("jar");
        fs::write(&jar, "").unwrap();
        fs::write(base.join("artifact-path.txt"), jar.to_string_lossy().as_bytes()).unwrap();
        archive(&root.join("web/target/other.war"), &[("index.html", "unrelated")]);

        let dest = deployment(root, &base, &c, false).unwrap();
        assert_eq!(fs::read_to_string(dest.join("index.html")).unwrap(), "web");
        assert!(artifact_is_current(root, &base, &c, &[]));

        // A new build that didn't produce this WAR must not deploy the previous one.
        let later = fs::metadata(&war).unwrap().modified().unwrap() + std::time::Duration::from_secs(5);
        fs::OpenOptions::new().write(true).open(&probe).unwrap().set_modified(later).unwrap();
        assert!(!artifact_is_current(root, &base, &c, &[]));
        assert!(deployment(root, &base, &c, false).is_err());
    }

    #[test]
    fn an_invalid_recorded_artifact_requires_a_build_even_if_another_war_exists() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let target = root.join("web/target");
        fs::create_dir_all(&target).unwrap();
        let war = target.join("app.war");
        archive(&war, &[("index.html", "built")]);
        let jar = target.join("app.jar");
        fs::write(&jar, "").unwrap();
        let base = root.join("cache");
        fs::create_dir(&base).unwrap();
        let mut c = config();
        c.extras.params.insert("artifact".into(), "maven:web/pom.xml".into());
        fs::write(base.join("artifact-id.txt"), "maven:web/pom.xml").unwrap();
        for path in [jar, target.join("missing.war")] {
            fs::write(base.join("artifact-path.txt"), path.to_str().unwrap()).unwrap();
            assert!(!artifact_is_current(root, &base, &c, &[]));
        }
        fs::write(base.join("artifact-path.txt"), war.to_str().unwrap()).unwrap();
        assert!(artifact_is_current(root, &base, &c, &[]));
    }

    #[test]
    fn up_to_date_check_follows_the_selected_artifact_when_cwd_is_missing() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module = root.join("web");
        fs::create_dir_all(module.join("src/main/resources")).unwrap();
        fs::create_dir_all(module.join("target")).unwrap();
        fs::write(root.join("pom.xml"), "<project/>").unwrap();
        fs::write(module.join("pom.xml"), "<project/>").unwrap();
        let source = module.join("src/main/resources/applicationContext.xml");
        fs::write(&source, "<beans/>").unwrap();
        let war = module.join("target/app.war");
        archive(&war, &[("WEB-INF/web.xml", "<web-app/>")]);
        let base = root.join("cache");
        fs::create_dir_all(&base).unwrap();
        // A previous IDE build recorded its archive, as `ide_build::web::build` leaves behind.
        fs::write(base.join("artifact-id.txt"), "maven:web/pom.xml").unwrap();
        fs::write(base.join("artifact-path.txt"), war.to_string_lossy().as_bytes()).unwrap();
        // Older configs may not carry the artifact's module as `cwd` (the UI sets it today).
        let mut c = config();
        c.extras.params.insert("artifact".into(), "maven:web/pom.xml".into());
        assert!(artifact_is_current(root, &base, &c, &[]));
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&source, "<beans><edited/></beans>").unwrap();
        assert!(!artifact_is_current(root, &base, &c, &[]));
    }

    #[test]
    fn up_to_date_check_watches_web_resources_outside_src() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module = root.join("web");
        fs::create_dir_all(module.join("src/main/java")).unwrap();
        fs::create_dir_all(module.join("target")).unwrap();
        fs::create_dir_all(module.join("WebContent/WEB-INF")).unwrap();
        fs::write(
            module.join("pom.xml"),
            "<project><plugin><artifactId>maven-war-plugin</artifactId><configuration><webResources>\
             <resource><directory>WebContent</directory></resource></webResources></configuration></plugin></project>",
        )
        .unwrap();
        fs::write(module.join("src/main/java/App.java"), "class App {}").unwrap();
        let web_xml = module.join("WebContent/WEB-INF/web.xml");
        fs::write(&web_xml, "<web-app/>").unwrap();
        let war = module.join("target/app.war");
        archive(&war, &[("WEB-INF/web.xml", "<web-app/>"), ("index.html", "built")]);
        let base = root.join("cache");
        fs::create_dir_all(&base).unwrap();
        let mut c = config();
        c.cwd = Some(ide_core::IpcPath(PathBuf::from("web")));
        c.extras.params.insert("artifact".into(), "maven:web/pom.xml".into());
        assert!(artifact_is_current(root, &base, &c, &[]));
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&web_xml, "<web-app><edited/></web-app>").unwrap();
        assert!(!artifact_is_current(root, &base, &c, &[]));
    }

    #[test]
    fn up_to_date_check_watches_the_modules_the_war_depends_on() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let web = root.join("web");
        let dao = root.join("dao");
        fs::create_dir_all(web.join("src/main/java")).unwrap();
        fs::create_dir_all(web.join("target")).unwrap();
        fs::create_dir_all(dao.join("src/main/resources/mapper")).unwrap();
        fs::write(web.join("pom.xml"), "<project/>").unwrap();
        fs::write(dao.join("pom.xml"), "<project/>").unwrap();
        fs::write(web.join("src/main/java/App.java"), "class App {}").unwrap();
        let mapper = dao.join("src/main/resources/mapper/UserMapper.xml");
        fs::write(&mapper, "<mapper/>").unwrap();
        archive(&web.join("target/app.war"), &[("WEB-INF/web.xml", "<web-app/>")]);
        let base = root.join("cache");
        fs::create_dir_all(&base).unwrap();
        let mut c = config();
        c.cwd = Some(ide_core::IpcPath(PathBuf::from("web")));
        c.extras.params.insert("artifact".into(), "maven:web/pom.xml".into());
        let modules = [PathBuf::from(""), PathBuf::from("web"), PathBuf::from("dao")];
        assert!(artifact_is_current(root, &base, &c, &modules));
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&mapper, "<mapper><select/></mapper>").unwrap();
        assert!(!artifact_is_current(root, &base, &c, &modules), "a dependency module's XML changed");
        assert!(artifact_is_current(root, &base, &c, &[]), "without the build's modules only the WAR module counts");
    }

    #[test]
    fn artifact_module_prefers_cwd_then_selected_artifact() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module_of = |cwd: Option<&str>, artifact: Option<&str>| {
            let mut c = config();
            c.cwd = cwd.map(|d| ide_core::IpcPath(PathBuf::from(d)));
            if let Some(id) = artifact {
                c.extras.params.insert("artifact".into(), id.into());
            }
            artifact_module_dir(root, &c)
        };
        // The UI keeps `cwd` on the artifact's module; it wins over a stale selection.
        assert_eq!(module_of(Some("web"), Some("maven:other/pom.xml")), root.join("web"));
        assert_eq!(module_of(None, Some("maven:web/pom.xml")), root.join("web"));
        assert_eq!(module_of(None, Some("maven:pom.xml")), root);
        assert_eq!(module_of(None, Some("gradle::web")), root.join("web"));
        assert_eq!(module_of(None, Some("gradle::")), root);
        assert_eq!(module_of(None, Some("gradle:[\"sub\",\":web\"]")), root.join("sub/web"));
        assert_eq!(module_of(None, Some("other:whatever")), root);
        assert_eq!(module_of(None, None), root);
        assert_eq!(module_of(Some("web"), None), root.join("web"));
    }

    #[test]
    fn prepares_isolated_base_and_jdwp_only_for_run() {
        let tmp = tempfile::tempdir().unwrap();
        check_prepared_paths(tmp.path());
    }
    /// `CATALINA_OPTS` of a prepared Tomcat configuration (`debug` or run) with the given user options.
    fn prepared_opts(debug: bool, vm_options: &str, catalina_opts: Option<&str>) -> String {
        prepared(debug, vm_options, catalina_opts, &[]).0
    }
    /// The same, with more parameters, and the note of `prepare`.
    fn prepared(
        debug: bool,
        vm_options: &str,
        catalina_opts: Option<&str>,
        params: &[(&str, &str)],
    ) -> (String, Option<String>) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let home = root.join("home");
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::create_dir_all(home.join("conf")).unwrap();
        fs::create_dir_all(root.join("WebRoot")).unwrap();
        fs::write(home.join("bin/catalina.sh"), "").unwrap();
        fs::write(home.join("bin/catalina.bat"), "").unwrap();
        archive(
            &home.join("lib/catalina.jar"),
            &[("org/apache/catalina/util/ServerInfo.properties", "server.info=Apache Tomcat/10.1")],
        );
        let server = "<Server port='8005'><Service><Connector port='8080'/><Engine name='Catalina'><Host name='localhost'/></Engine></Service></Server>";
        fs::write(home.join("conf/server.xml"), server).unwrap();
        let mut c = config();
        for (k, v) in [
            ("tomcatHome", "home"),
            ("deployment", "directory"),
            ("deploymentPath", "WebRoot"),
            ("contextPath", "/app"),
            ("tomcatDebug", if debug { "true" } else { "false" }),
            ("vmOptions", vm_options),
        ]
        .into_iter()
        .chain(params.iter().copied())
        {
            c.extras.params.insert(k.into(), v.into());
        }
        if let Some(opts) = catalina_opts {
            c.env.insert("CATALINA_OPTS".into(), opts.into());
        }
        let note = prepare(root, &root.join("cache"), &mut c).unwrap();
        (c.env["CATALINA_OPTS"].clone(), note)
    }
    #[test]
    fn starts_the_attach_listener_right_before_the_debug_agent() {
        let opts = prepared_opts(true, "-Xmx256m", None);
        assert_eq!(
            opts.contains(" -XX:+StartAttachListener -agentlib:jdwp=transport=dt_socket"),
            !cfg!(windows),
            "{opts}"
        );
        assert!(!prepared_opts(false, "-Xmx256m", None).contains("StartAttachListener"));
    }
    #[test]
    fn enhanced_redefinition_needs_debug_and_jetbrains_runtime() {
        use crate::java_hotswap::OPTION;
        let jdk = |implementor: &str| {
            let dir = tempfile::tempdir().unwrap();
            fs::create_dir_all(dir.path().join("bin")).unwrap();
            fs::write(dir.path().join("bin/java"), "").unwrap();
            fs::write(dir.path().join("release"), format!("IMPLEMENTOR=\"{implementor}\"\n")).unwrap();
            dir
        };
        let (jbr, temurin) = (jdk("JetBrains s.r.o."), jdk("Eclipse Adoptium"));
        let run = |debug: bool, jre: Option<&Path>, vm: &str| {
            let jre = jre.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
            let (opts, note) =
                prepared(debug, vm, None, &[("enhancedClassRedefinition", "true"), ("jre", jre.as_str())]);
            (opts.matches(OPTION).count(), note)
        };
        assert_eq!(run(true, Some(jbr.path()), ""), (1, None));
        assert_eq!(run(true, Some(jbr.path()), OPTION), (1, None), "already among the VM options");
        assert_eq!(run(false, Some(jbr.path()), ""), (0, None), "Run is unchanged");
        let (count, note) = run(true, Some(temurin.path()), "");
        assert_eq!(count, 0);
        assert!(note.unwrap().contains("is not a JetBrains Runtime"));
        let (count, note) = run(true, None, "");
        assert_eq!(count, 0);
        assert!(note.unwrap().contains("is unknown"));
    }
    #[test]
    fn no_attach_listener_for_windows() {
        assert!(wants_attach_listener(" -Xmx256m", false));
        assert!(!wants_attach_listener(" -Xmx256m", true));
        assert!(!wants_attach_listener(" -XX:+DisableAttachMechanism", false));
    }
    #[test]
    fn keeps_user_attach_opt_out() {
        for vm in ["-XX:+DisableAttachMechanism", "-XX:+StartAttachListener", "-XX:-StartAttachListener"] {
            let opts = prepared_opts(true, vm, None);
            assert_eq!(
                opts.matches("StartAttachListener").count(),
                vm.matches("StartAttachListener").count(),
                "{opts}"
            );
            assert!(opts.contains("-agentlib:jdwp="), "{opts}");
        }
        let opts = prepared_opts(true, "", Some("-XX:+DisableAttachMechanism"));
        assert!(!opts.contains("StartAttachListener"), "{opts}");
        assert!(opts.contains("-agentlib:jdwp="), "{opts}");
    }
    #[cfg(windows)]
    #[test]
    fn prepares_plain_windows_paths_from_verbatim_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = PathBuf::from(format!(r"\\?\{}", ide_core::canonicalize(tmp.path()).unwrap().display()));
        check_prepared_paths(&root);
    }
    #[test]
    fn requires_existing_optional_connectors_and_keeps_http_separate_from_tls() {
        let xml = "<Server><Connector port='8443' SSLEnabled='true'/><Connector port='9443' SSLEnabled='true'/><Connector port='8080'/></Server>";
        assert_eq!(read_server_xml_ports(xml), (Some(8080), Some(8443), None, None));
        let patched = patch_server_xml_with_ports(
            xml,
            TomcatPorts { http: 18080, https: Some(18443), shutdown: 18005, ajp: None },
            "secret",
        )
        .unwrap();
        assert!(patched.contains("port=\"18080\""));
        assert!(patched.contains("port=\"18443\""));
        let plain = "<Server><Connector port='8080'/></Server>";
        for (https, ajp, label) in [(Some(8443), None, "HTTPS"), (None, Some(8009), "AJP")] {
            let error =
                patch_server_xml_with_ports(plain, TomcatPorts { http: 8080, https, ajp, shutdown: 8005 }, "secret")
                    .unwrap_err();
            assert!(error.to_string().contains(label));
        }
    }

    fn check_prepared_paths(root: &Path) {
        let home = root.join("Tomcat Home");
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::create_dir_all(home.join("conf")).unwrap();
        fs::create_dir_all(root.join("WebRoot")).unwrap();
        fs::write(home.join("bin/catalina.sh"), "").unwrap();
        fs::write(home.join("bin/catalina.bat"), "").unwrap();
        archive(
            &home.join("lib/catalina.jar"),
            &[("org/apache/catalina/util/ServerInfo.properties", "server.info=Apache Tomcat/10.1")],
        );
        let server = "<Server port='8005'><Service><Connector port='8080'/><Engine name='Catalina'><Host name='localhost'/></Engine></Service></Server>";
        fs::write(home.join("conf/server.xml"), server).unwrap();
        let mut c = config();
        for (k, v) in [
            ("tomcatHome", "Tomcat Home"),
            ("deployment", "directory"),
            ("deploymentPath", "WebRoot"),
            ("contextPath", "/app"),
            ("tomcatDebug", "true"),
            ("vmOptions", "-Xmx256m"),
        ] {
            c.extras.params.insert(k.into(), v.into());
        }
        c.env.insert("JAVA_HOME".into(), "/jdk with spaces".into());
        let cache = root.join("cache");
        prepare(root, &cache, &mut c).unwrap();
        assert_eq!(fs::read_to_string(home.join("conf/server.xml")).unwrap(), server);
        let base = PathBuf::from(&c.env["CATALINA_BASE"]);
        let context = base.join("conf/Catalina/localhost/app.xml");
        let doc = ide_core::canonicalize(root.join("WebRoot")).unwrap();
        assert_eq!(fs::read_to_string(&context).unwrap(), context_xml(&doc, false));
        assert_eq!(c.env["CATALINA_HOME"], ide_core::canonicalize(&home).unwrap().to_string_lossy());
        assert_eq!(base, ide_core::canonicalize(base_dir(&cache, &c.id)).unwrap());
        assert!(c.env["CATALINA_OPTS"].contains("suspend=n,address=127.0.0.1:0"));
        assert_eq!(c.env["CATALINA_OPTS"].contains(" -XX:+StartAttachListener -agentlib:jdwp="), !cfg!(windows));
        assert!(c.env["CATALINA_OPTS"].contains("-Xmx256m"));
        assert!(!c.env.get("JAVA_OPTS").is_some_and(|s| s.contains("jdwp")));
        assert_eq!(c.env["JRE_HOME"], "/jdk with spaces");
        let stop = c.extras.stop_command.as_ref().unwrap();
        assert!(stop.contains("stop"));
        let script = if cfg!(windows) { "catalina.bat" } else { "catalina.sh" };
        assert!(stop.contains(script));

        fs::create_dir_all(root.join("JDK Home/bin")).unwrap();
        fs::write(root.join("JDK Home/release"), "JAVA_VERSION=\"21\"\nIMPLEMENTOR=\"JetBrains s.r.o.\"\n").unwrap();
        c.extras.params.insert("jre".into(), "JDK Home".into());
        c.extras.params.insert("enhancedClassRedefinition".into(), "true".into());
        prepare(root, &cache, &mut c).unwrap();
        let jre = ide_core::canonicalize(root.join("JDK Home")).unwrap();
        for key in ["JAVA_HOME", "JRE_HOME"] {
            assert_eq!(c.env[key], jre.to_string_lossy());
        }
        assert!(c.env["CATALINA_OPTS"].contains("-XX:+AllowEnhancedClassRedefinition"));
        fs::write(root.join("JDK Home/release"), "JAVA_VERSION=\"21\"\nIMPLEMENTOR=\"Eclipse Adoptium\"\n").unwrap();
        c.env.remove("CATALINA_OPTS");
        prepare(root, &cache, &mut c).unwrap();
        assert!(!c.env["CATALINA_OPTS"].contains("-XX:+AllowEnhancedClassRedefinition"));
        assert!(!c.command.contains(r"\\?\"));
        assert!(c.args.iter().all(|arg| !arg.contains(r"\\?\")));
        assert!(!c.extras.stop_command.as_ref().unwrap().contains(r"\\?\"));
        assert!(c.env.values().all(|value| !value.contains(r"\\?\")));
        assert!(!fs::read_to_string(context).unwrap().contains(r"\\?\"));
        // Serialized library lists use semicolons, including Windows drive letters.
        c.env.remove("CATALINA_OPTS");
        c.extras
            .params
            .insert("tomcatLibraries".into(), r"C:\Tomcat\lib\servlet-api.jar;D:\extra lib\extra.jar".into());
        c.extras.params.insert("startupEnvDebug".into(), "EMPTY=\nJAVA_OPTS=-Dmode=debug".into());
        prepare(root, &cache, &mut c).unwrap();
        let separator = if cfg!(windows) { ";" } else { ":" };
        assert_eq!(c.env["CLASSPATH"], [r"C:\Tomcat\lib\servlet-api.jar", r"D:\extra lib\extra.jar"].join(separator));
        assert_eq!(c.env["EMPTY"], "");
        assert_eq!(c.env["JAVA_OPTS"], "-Dmode=debug");
        assert_eq!(c.env["CATALINA_OPTS"].matches("-agentlib:jdwp").count(), 1);
    }

    #[test]
    fn supports_idea_custom_base_ports_context_descriptor_and_instance_webapps() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let home = root.join("Tomcat Home");
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::create_dir_all(home.join("conf")).unwrap();
        fs::create_dir_all(home.join("webapps/manager")).unwrap();
        fs::write(home.join("webapps/manager/index.html"), "manager").unwrap();
        fs::create_dir_all(root.join("WebRoot")).unwrap();
        fs::write(home.join("bin/catalina.sh"), "").unwrap();
        fs::write(home.join("bin/catalina.bat"), "").unwrap();
        archive(
            &home.join("lib/catalina.jar"),
            &[("org/apache/catalina/util/ServerInfo.properties", "server.info=Apache Tomcat/10.1")],
        );
        fs::write(home.join("lib/jsp-api.jar"), "").unwrap();
        fs::write(home.join("lib/servlet-api.jar"), "").unwrap();
        let validated = validate_home(&home).unwrap();
        assert_eq!(validated.libraries.len(), 2);
        assert!(validated.libraries[0].ends_with("jsp-api.jar"));
        assert!(validated.libraries[1].ends_with("servlet-api.jar"));
        let server = "<Server port='8005'><Service><Connector port='8080' protocol='HTTP/1.1'/><Connector port='8443' protocol='HTTP/1.1' SSLEnabled='true'/><Connector port='8009' protocol='AJP/1.3'/><Engine name='Catalina'><Host name='localhost'/></Engine></Service></Server>";
        fs::write(home.join("conf/server.xml"), server).unwrap();
        fs::write(
            root.join("custom-context.xml"),
            "<Context privileged=\"true\"><Parameter name=\"env\" value=\"dev\"/></Context>",
        )
        .unwrap();

        let mut c = config();
        for (k, v) in [
            ("tomcatHome", "Tomcat Home"),
            ("tomcatBase", "custom-base"),
            ("deployment", "directory"),
            ("deploymentPath", "WebRoot"),
            ("contextPath", "/app"),
            ("contextDescriptor", "custom-context.xml"),
            ("httpPort", "18080"),
            ("httpsPort", "18443"),
            ("ajpPort", "18009"),
            ("shutdownPort", "18005"),
            ("jmxPort", "11099"),
            ("deployTomcatApps", "true"),
            ("preserveSessions", "false"),
        ] {
            c.extras.params.insert(k.into(), v.into());
        }
        let source = root.join("custom-base");
        copy_tree(&home.join("conf"), &source.join("conf")).unwrap();
        copy_tree(&home.join("webapps"), &source.join("webapps")).unwrap();
        let cache = root.join("cache");
        prepare(root, &cache, &mut c).unwrap();

        let base = PathBuf::from(&c.env["CATALINA_BASE"]);
        assert_eq!(base, ide_core::canonicalize(base_dir(&cache, &c.id)).unwrap());
        let patched_server = fs::read_to_string(base.join("conf/server.xml")).unwrap();
        assert!(patched_server.contains("port=\"18005\""));
        assert!(patched_server.contains("port=\"18080\""));
        assert!(patched_server.contains("redirectPort=\"18443\""));
        assert!(patched_server.contains("port=\"18443\""));
        assert!(patched_server.contains("port=\"18009\""));
        assert!(base.join("webapps/manager/index.html").is_file());
        let ctx_xml = fs::read_to_string(base.join("conf/Catalina/localhost/app.xml")).unwrap();
        assert!(ctx_xml.contains("privileged=\"true\""));
        assert!(ctx_xml.contains("<Parameter name=\"env\" value=\"dev\"/>"));
        assert!(c.env["CATALINA_OPTS"].contains("-Dcom.sun.management.jmxremote.port=11099"));
    }

    fn tree_hash(root: &Path) -> u64 {
        use std::hash::{Hash, Hasher};
        fn hash(dir: &Path, state: &mut std::hash::DefaultHasher) {
            let mut entries: Vec<_> = fs::read_dir(dir).unwrap().map(Result::unwrap).collect();
            entries.sort_by_key(|entry| entry.file_name());
            for entry in entries {
                entry.file_name().hash(state);
                let directory = entry.file_type().unwrap().is_dir();
                directory.hash(state);
                if directory {
                    hash(&entry.path(), state);
                } else {
                    fs::read(entry.path()).unwrap().hash(state);
                }
            }
        }
        let mut state = std::hash::DefaultHasher::new();
        hash(root, &mut state);
        state.finish()
    }

    #[test]
    fn recreates_owned_runtime_from_read_only_sources_with_optional_instance_apps() {
        for custom in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path();
            check_prepared_paths(root);
            let home = root.join("Tomcat Home");
            let source = if custom { root.join("custom-base") } else { home.clone() };
            if custom {
                copy_tree(&home.join("conf"), &source.join("conf")).unwrap();
            }
            for host in ["localhost", "other-host"] {
                let descriptors = source.join("conf/Catalina").join(host);
                fs::create_dir_all(&descriptors).unwrap();
                fs::write(descriptors.join("existing.xml"), "<Context reloadable='false'/>").unwrap();
            }
            fs::create_dir_all(source.join("webapps/instance-app")).unwrap();
            fs::write(source.join("webapps/instance-app/index.html"), "instance").unwrap();
            fs::write(source.join("conf/source.properties"), "from=source").unwrap();
            // The configured base, rather than HOME, supplies configuration and applications.
            if custom {
                fs::create_dir_all(home.join("webapps/home-only")).unwrap();
                fs::write(home.join("webapps/home-only/index.html"), "home").unwrap();
                fs::write(
                    source.join("conf/server.xml"),
                    fs::read_to_string(home.join("conf/server.xml"))
                        .unwrap()
                        .replace("<Server ", "<Server source='custom' "),
                )
                .unwrap();
            }
            let before_home = tree_hash(&home);
            let before_source = tree_hash(&source);
            let cache = root.join("cache");
            let mut c = config();
            c.extras.params.insert("tomcatHome".into(), "Tomcat Home".into());
            if custom {
                c.extras.params.insert("tomcatBase".into(), "custom-base".into());
            }
            c.extras.params.insert("artifact".into(), "maven:pom.xml".into());
            let base = effective_base_dir(root, &cache, &c).unwrap();
            fs::create_dir_all(&base).unwrap();
            let war = root.join("app.war");
            archive(&war, &[("WEB-INF/web.xml", "<web-app/>"), ("index.html", "app")]);
            fs::write(base.join("artifact-path.txt"), war.to_string_lossy().as_bytes()).unwrap();
            fs::write(base.join("artifact-id.txt"), "maven:pom.xml").unwrap();
            c.extras.params.insert("contextPath".into(), "/app".into());
            c.extras.params.insert("httpPort".into(), "18080".into());
            c.extras
                .params
                .insert("startupEnvRun".into(), format!("CATALINA_BASE={}\nCATALINA_HOME=wrong", source.display()));
            for deploy in [true, false, true] {
                fs::create_dir_all(base.join("work")).unwrap();
                fs::write(base.join("work/stale"), "old runtime").unwrap();
                c.extras.params.insert("deployTomcatApps".into(), deploy.to_string());
                prepare(root, &cache, &mut c).unwrap();
                assert_eq!(PathBuf::from(&c.env["CATALINA_BASE"]), base);
                assert_eq!(PathBuf::from(&c.env["CATALINA_HOME"]), ide_core::canonicalize(&home).unwrap());
                assert!(!base.join("work/stale").exists());
                for dir in ["logs", "temp", "work"] {
                    assert!(base.join(dir).is_dir());
                }
                assert_eq!(fs::read_to_string(base.join("conf/source.properties")).unwrap(), "from=source");
                let server = fs::read_to_string(base.join("conf/server.xml")).unwrap();
                assert!(server.contains("port=\"18080\""));
                assert_eq!(server.contains("source=\"custom\""), custom);
                assert_eq!(base.join("webapps/instance-app/index.html").exists(), deploy);
                assert!(!base.join("webapps/home-only").exists());
                for host in ["localhost", "other-host"] {
                    let descriptor = base.join("conf/Catalina").join(host).join("existing.xml");
                    assert_eq!(descriptor.exists(), deploy);
                    if deploy {
                        assert_eq!(
                            fs::read(descriptor).unwrap(),
                            fs::read(source.join("conf/Catalina").join(host).join("existing.xml")).unwrap()
                        );
                    }
                }
                assert!(base.join("conf/Catalina/localhost/app.xml").is_file());
                assert!(base.join("deployment/WEB-INF/web.xml").is_file());
                assert!(base.join("synced-files.json").is_file());
                let synced = base.join("deployment/WEB-INF/classes/Added.class");
                fs::create_dir_all(synced.parent().unwrap()).unwrap();
                fs::write(&synced, b"new bytecode").unwrap();
                update(root, &cache, &c, "reloadSynced").unwrap();
                assert_eq!(fs::read(&synced).unwrap(), b"new bytecode");
                update(root, &cache, &c, "redeploy").unwrap();
                assert_eq!(tree_hash(&home), before_home);
                assert_eq!(tree_hash(&source), before_source);
            }
        }
    }

    #[test]
    fn rejects_runtime_overlapping_either_source_before_any_write() {
        let tmp = tempfile::tempdir().unwrap();
        check_prepared_paths(tmp.path());
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let cache = root.join("cache");
        let mut c = config();
        c.extras.params.insert("tomcatHome".into(), "Tomcat Home".into());
        let base = base_dir(&cache, &c.id);
        for source in [base.clone(), base.join("nested"), cache.clone()] {
            for key in ["tomcatHome", "tomcatBase"] {
                let mut c = c.clone();
                c.extras.params.insert(key.into(), source.to_string_lossy().into_owned());
                let before = tree_hash(&root);
                assert!(effective_base_dir(&root, &cache, &c).unwrap_err().to_string().contains("must not overlap"));
                assert!(prepare(&root, &cache, &mut c).is_err());
                assert!(update(&root, &cache, &c, "redeploy").is_err());
                assert_eq!(tree_hash(&root), before);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_runtime_overlaps_through_symlink_aliases() {
        let tmp = tempfile::tempdir().unwrap();
        check_prepared_paths(tmp.path());
        let root = tmp.path();
        let home = root.join("Tomcat Home");
        let alias = root.join("alias");
        std::os::unix::fs::symlink(&home, &alias).unwrap();
        let mut c = config();
        c.extras.params.insert("tomcatHome".into(), "Tomcat Home".into());
        let before = tree_hash(&home);
        assert!(effective_base_dir(root, &alias.join("missing-cache"), &c).is_err());
        assert!(prepare(root, &alias.join("missing-cache"), &mut c).is_err());
        let cache = root.join("cache");
        let base = base_dir(&cache, &c.id);
        fs::remove_dir_all(&base).unwrap();
        std::os::unix::fs::symlink(&home, &base).unwrap();
        assert!(effective_base_dir(root, &cache, &c).is_err());
        assert!(prepare(root, &cache, &mut c).is_err());
        assert!(update(root, &cache, &c, "resources").is_err());
        assert_eq!(tree_hash(&home), before);
        fs::remove_file(&base).unwrap();
        fs::create_dir_all(&base).unwrap();
        let source_alias = root.join("base-alias");
        std::os::unix::fs::symlink(&base, &source_alias).unwrap();
        c.extras.params.insert("tomcatBase".into(), source_alias.to_string_lossy().into_owned());
        assert!(effective_base_dir(root, &cache, &c).is_err());
    }

    #[test]
    fn imports_idea_app_servers_detects_tomee_reads_server_xml_ports_and_patches_catalina_properties() {
        let idea_xml = r#"<application>
  <component name="AppserversManager">
    <ServerDK NAME="Tomcat 9.0.78">
      <option name="SOURCE_INTEGRATION_NAME" value="Tomcat Server" />
      <DATA>
        <option name="CATALINA_HOME" value="$USER_HOME$/Documents/tomcat/apache-tomcat-9.0.82" />
        <option name="CATALINA_BASE" value="" />
      </DATA>
    </ServerDK>
    <ServerDK NAME="Tomcat10">
      <option name="SOURCE_INTEGRATION_NAME" value="Tomcat Server" />
      <DATA>
        <option name="CATALINA_HOME" value="$USER_HOME$/Documents/tomcat/apache-tomcat-10.1.57" />
        <option name="CATALINA_BASE" value="$USER_HOME$/Documents/tomcat/base-10" />
      </DATA>
    </ServerDK>
    <LibraryTable>
      <library name="Tomcat10">
        <CLASSES>
          <root url="jar://$USER_HOME$/Documents/tomcat/apache-tomcat-10.1.57/lib/jsp-api.jar!/" />
          <root url="jar://$USER_HOME$/Documents/tomcat/apache-tomcat-10.1.57/lib/servlet-api.jar!/" />
        </CLASSES>
      </library>
    </LibraryTable>
  </component>
</application>"#;
        let parsed = parse_idea_app_servers(idea_xml, Path::new("/Users/demo"));
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "Tomcat 9.0.78");
        assert_eq!(parsed[0].home, PathBuf::from("/Users/demo/Documents/tomcat/apache-tomcat-9.0.82"));
        assert_eq!(parsed[0].base, None);
        assert_eq!(parsed[1].name, "Tomcat10");
        assert_eq!(parsed[1].home, PathBuf::from("/Users/demo/Documents/tomcat/apache-tomcat-10.1.57"));
        assert_eq!(parsed[1].base, Some(PathBuf::from("/Users/demo/Documents/tomcat/base-10")));
        assert_eq!(
            parsed[1].libraries,
            vec![
                "/Users/demo/Documents/tomcat/apache-tomcat-10.1.57/lib/jsp-api.jar",
                "/Users/demo/Documents/tomcat/apache-tomcat-10.1.57/lib/servlet-api.jar",
            ]
        );

        let server_xml = "<Server port='8005'><Service><Connector port='8080' protocol='HTTP/1.1'/><Connector port='8443' SSLEnabled='true'/><Connector port='8009' protocol='AJP/1.3'/></Service></Server>";
        assert_eq!(read_server_xml_ports(server_xml), (Some(8080), Some(8443), Some(8009), Some(8005)));

        let patched_props = patch_catalina_properties(
            "package.access=sun.\ncommon.loader=\"${catalina.base}/lib\",\"${catalina.home}/lib/*.jar\"\n",
            &["/opt/extra/driver.jar".into()],
        );
        assert!(patched_props.contains(
            "common.loader=\"${catalina.base}/lib\",\"${catalina.home}/lib/*.jar\",\"/opt/extra/driver.jar\""
        ));

        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("tomee");
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::create_dir_all(home.join("conf")).unwrap();
        fs::write(home.join("bin/catalina.sh"), "").unwrap();
        archive(
            &home.join("lib/catalina.jar"),
            &[("org/apache/catalina/util/ServerInfo.properties", "server.info=Apache Tomcat (TomEE)/9.0.82\n")],
        );
        fs::write(home.join("lib/tomee-catalina-9.1.2.jar"), "").unwrap();
        fs::write(home.join("conf/server.xml"), server_xml).unwrap();
        let info = validate_home(&home).unwrap();
        assert!(info.tomee);
        assert_eq!(info.http_port, Some(8080));
        assert_eq!(info.https_port, Some(8443));
        assert_eq!(info.ajp_port, Some(8009));
        assert_eq!(info.shutdown_port, Some(8005));
    }

    #[test]
    fn splits_extra_deployments_into_configs_with_their_own_state() {
        let mut c = config();
        c.cwd = Some(PathBuf::from("web").into());
        for (k, v) in [
            ("deployment", "artifact"),
            ("artifact", "maven:web/pom.xml"),
            ("contextPath", "/web"),
            ("contextDescriptor", "web/context.xml"),
            (
                "extraDeployments",
                r#"[{"deployment":"artifact","artifact":"maven:service/pom.xml","artifactName":"service","contextPath":"/service","module":"service"},{"deployment":"directory","deploymentPath":"static"}]"#,
            ),
        ] {
            c.extras.params.insert(k.into(), v.into());
        }
        let configs = deployment_configs(&c).unwrap();
        assert_eq!(configs.len(), 3);
        assert_eq!(configs[0], c);
        let base = Path::new("/base");
        assert_eq!(state_dir(base, &configs[0]), base);
        let service = &configs[1].extras.params;
        assert_eq!(service["artifact"], "maven:service/pom.xml");
        assert_eq!(service["contextPath"], "/service");
        // The first deployment's own fields don't leak into the others.
        assert!(!service.contains_key("contextDescriptor") && !service.contains_key("extraDeployments"));
        assert_eq!(configs[1].cwd.as_ref().map(|c| c.0.clone()), Some(PathBuf::from("service")));
        assert_eq!(state_dir(base, &configs[1]), base.join("deployments/1"));
        let static_dir = &configs[2].extras.params;
        assert_eq!((static_dir["deployment"].as_str(), static_dir["deploymentPath"].as_str()), ("directory", "static"));
        assert!(!static_dir.contains_key("artifact") && configs[2].cwd.is_none());
        assert_eq!(state_dir(base, &configs[2]), base.join("deployments/2"));

        c.extras.params.insert("extraDeployments".into(), "not json".into());
        assert!(deployment_configs(&c).is_err());
    }

    #[test]
    fn deploys_every_deployment_with_its_own_context() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let home = root.join("Tomcat Home");
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::create_dir_all(home.join("conf")).unwrap();
        fs::write(home.join("bin/catalina.sh"), "").unwrap();
        fs::write(home.join("bin/catalina.bat"), "").unwrap();
        archive(
            &home.join("lib/catalina.jar"),
            &[("org/apache/catalina/util/ServerInfo.properties", "server.info=Apache Tomcat/10.1")],
        );
        let server = "<Server port='8005'><Service><Connector port='8080'/><Engine name='Catalina'><Host name='localhost'/></Engine></Service></Server>";
        fs::write(home.join("conf/server.xml"), server).unwrap();
        fs::create_dir_all(root.join("WebRoot")).unwrap();
        fs::create_dir_all(root.join("Admin")).unwrap();
        archive(&root.join("service/target/service.war"), &[("WEB-INF/web.xml", "<web-app/>")]);
        let mut c = config();
        for (k, v) in [
            ("tomcatHome", "Tomcat Home"),
            ("deployment", "directory"),
            ("deploymentPath", "WebRoot"),
            ("contextPath", "/"),
            (
                "extraDeployments",
                r#"[{"deployment":"artifact","artifact":"maven:service/pom.xml","artifactName":"service","module":"service"},{"deployment":"directory","deploymentPath":"Admin","contextPath":"/admin"}]"#,
            ),
        ] {
            c.extras.params.insert(k.into(), v.into());
        }
        let cache = root.join("cache");
        let base = base_dir(&cache, &c.id);
        // A build recorded for the second deployment survives the runtime's recreation.
        let war = root.join("service/target/service.war");
        fs::create_dir_all(base.join("deployments/1")).unwrap();
        fs::write(base.join("deployments/1/artifact-id.txt"), "maven:service/pom.xml").unwrap();
        fs::write(base.join("deployments/1/artifact-path.txt"), war.to_string_lossy().as_bytes()).unwrap();
        prepare(root, &cache, &mut c).unwrap();
        let base = PathBuf::from(&c.env["CATALINA_BASE"]);
        let contexts = base.join("conf/Catalina/localhost");
        let doc_base = |name: &str| fs::read_to_string(contexts.join(name)).unwrap();
        assert!(doc_base("ROOT.xml").contains("WebRoot"));
        let service = base.join("deployments").join("1").join("deployment");
        assert!(doc_base("service.xml").contains(&format!("docBase=\"{}\"", escape(&service.to_string_lossy()))));
        assert!(service.join("WEB-INF/web.xml").is_file());
        assert!(base.join("deployments/1/artifact-path.txt").is_file());
        assert!(doc_base("admin.xml").contains("Admin"));

        // Redeploy touches each context; a context path used twice is refused.
        update(root, &cache, &c, "redeploy").unwrap();
        c.extras.params.insert(
            "extraDeployments".into(),
            r#"[{"deployment":"directory","deploymentPath":"Admin","contextPath":"/"}]"#.into(),
        );
        let error = prepare(root, &cache, &mut c).unwrap_err().to_string();
        assert!(error.contains("Two deployments use the application context /"), "{error}");
    }

    #[test]
    fn deploys_recorded_exploded_artifact_directory_directly() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let home = root.join("Tomcat Home");
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::create_dir_all(home.join("conf")).unwrap();
        fs::write(home.join("bin/catalina.sh"), "").unwrap();
        fs::write(home.join("bin/catalina.bat"), "").unwrap();
        archive(
            &home.join("lib/catalina.jar"),
            &[("org/apache/catalina/util/ServerInfo.properties", "server.info=Apache Tomcat/10.1")],
        );
        let server = "<Server port='8005'><Service><Connector port='8080'/><Engine name='Catalina'><Host name='localhost'/></Engine></Service></Server>";
        fs::write(home.join("conf/server.xml"), server).unwrap();
        let exploded = root.join("out/artifacts/EJSH_war_exploded");
        fs::create_dir_all(exploded.join("WEB-INF")).unwrap();
        fs::write(exploded.join("WEB-INF/web.xml"), "<web-app/>").unwrap();

        let mut c = config();
        for (k, v) in [
            ("tomcatHome", "Tomcat Home"),
            ("deployment", "artifact"),
            ("artifact", "project:EJSH:war exploded"),
            ("artifactName", "EJSH"),
        ] {
            c.extras.params.insert(k.into(), v.into());
        }
        let cache = root.join("cache");
        let base = base_dir(&cache, &c.id);
        fs::create_dir_all(&base).unwrap();
        fs::write(base.join("artifact-id.txt"), "project:EJSH:war exploded").unwrap();
        fs::write(base.join("artifact-path.txt"), exploded.to_string_lossy().as_bytes()).unwrap();

        prepare(root, &cache, &mut c).unwrap();
        let runtime = PathBuf::from(&c.env["CATALINA_BASE"]);
        let ctx = fs::read_to_string(runtime.join("conf/Catalina/localhost/EJSH.xml")).unwrap();
        assert!(ctx.contains(&format!("docBase=\"{}\"", escape(&exploded.to_string_lossy()))), "{ctx}");
        assert!(artifact_is_current(root, &runtime, &c, &[]));
    }

    #[test]
    fn reads_catalina_and_localhost_logs_incrementally_ignoring_access_logs() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let home = root.join("tomcat");
        fs::create_dir_all(&home).unwrap();
        let mut c = config();
        c.extras.params.insert("tomcatHome".into(), "tomcat".into());
        let cache = root.join("cache");

        // Missing logs directory returns an empty chunk without error.
        let empty = read_log(root, &cache, &c, "catalina", None, 0).unwrap();
        assert_eq!(empty.file, None);
        assert!(empty.text.is_empty());

        let logs = effective_base_dir(root, &cache, &c).unwrap().join("logs");
        fs::create_dir_all(&logs).unwrap();
        // Access logs must never match `localhost`.
        fs::write(logs.join("localhost_access_log.2026-12-02.txt"), "127.0.0.1 GET /\n").unwrap();
        assert_eq!(read_log(root, &cache, &c, "localhost", None, 0).unwrap().file, None);

        let cat_old = logs.join("catalina.2026-12-01.log");
        let cat_new = logs.join("catalina.2026-12-02.log");
        let loc_file = logs.join("localhost.2026-12-02.log");
        fs::write(&cat_old, "old line\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&cat_new, "first\n").unwrap();
        fs::write(&loc_file, "context initialized\n").unwrap();

        let first = read_log(root, &cache, &c, "catalina", None, 0).unwrap();
        assert_eq!(first.file.as_deref(), Some(cat_new.to_string_lossy().as_ref()));
        assert_eq!(first.text, "first\n");
        assert!(first.reset);

        let mut f = fs::OpenOptions::new().append(true).open(&cat_new).unwrap();
        writeln!(f, "second").unwrap();
        let delta = read_log(root, &cache, &c, "catalina", first.file.as_deref(), first.next_offset).unwrap();
        assert_eq!(delta.text, "second\n");
        assert!(!delta.reset);

        // Truncating resets offset and reads current content again.
        fs::write(&cat_new, "restarted\n").unwrap();
        let truncated = read_log(root, &cache, &c, "catalina", delta.file.as_deref(), delta.next_offset).unwrap();
        assert!(truncated.reset);
        assert_eq!(truncated.text, "restarted\n");

        let localhost = read_log(root, &cache, &c, "localhost", None, 0).unwrap();
        assert_eq!(localhost.file.as_deref(), Some(loc_file.to_string_lossy().as_ref()));
        assert_eq!(localhost.text, "context initialized\n");
    }

    #[test]
    fn inspects_and_controls_individual_deployments() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let home = root.join("tomcat");
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::create_dir_all(home.join("conf")).unwrap();
        fs::write(home.join("bin/catalina.sh"), "").unwrap();
        fs::write(home.join("bin/catalina.bat"), "").unwrap();
        archive(
            &home.join("lib/catalina.jar"),
            &[("org/apache/catalina/util/ServerInfo.properties", "server.info=Apache Tomcat/10.1")],
        );
        let server = "<Server port='8005'><Service><Connector port='8080'/><Engine name='Catalina'><Host name='localhost'/></Engine></Service></Server>";
        fs::write(home.join("conf/server.xml"), server).unwrap();
        fs::create_dir_all(root.join("WebRoot/WEB-INF")).unwrap();
        fs::write(root.join("WebRoot/WEB-INF/web.xml"), "<web-app/>").unwrap();
        fs::create_dir_all(root.join("Admin/WEB-INF")).unwrap();
        fs::write(root.join("Admin/WEB-INF/web.xml"), "<web-app/>").unwrap();

        let mut c = config();
        for (k, v) in [
            ("tomcatHome", "tomcat"),
            ("deployment", "directory"),
            ("deploymentPath", "WebRoot"),
            ("contextPath", "/"),
            ("extraDeployments", r#"[{"deployment":"directory","deploymentPath":"Admin","contextPath":"/admin"}]"#),
        ] {
            c.extras.params.insert(k.into(), v.into());
        }
        let cache = root.join("cache");
        prepare(root, &cache, &mut c).unwrap();

        let contexts = effective_base_dir(root, &cache, &c).unwrap().join("conf/Catalina/localhost");
        let infos = deployment_info(root, &cache, &c).unwrap();
        assert_eq!(infos.len(), 2);
        assert_eq!(infos[0].descriptor_name, "ROOT");
        assert_eq!(infos[1].descriptor_name, "admin");

        assert_eq!(deployment_action(root, &cache, &c, 1, "undeploy").unwrap(), infos[1]);
        assert!(contexts.join("ROOT.xml").is_file());
        assert!(!contexts.join("admin.xml").exists());
        assert_eq!(deployment_info(root, &cache, &c).unwrap(), infos);

        assert_eq!(deployment_action(root, &cache, &c, 1, "deploy").unwrap(), infos[1]);
        assert!(contexts.join("admin.xml").is_file());
        assert_eq!(deployment_action(root, &cache, &c, 0, "redeploy").unwrap(), infos[0]);
        assert!(contexts.join("ROOT.xml").is_file());
    }

    #[test]
    fn strips_inline_contexts_in_server_xml_that_would_shadow_deployments() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let home = root.join("tomcat");
        fs::create_dir_all(home.join("bin")).unwrap();
        fs::create_dir_all(home.join("conf")).unwrap();
        fs::write(home.join("bin/catalina.sh"), "").unwrap();
        fs::write(home.join("bin/catalina.bat"), "").unwrap();
        archive(
            &home.join("lib/catalina.jar"),
            &[("org/apache/catalina/util/ServerInfo.properties", "server.info=Apache Tomcat/8.5")],
        );
        let server = r#"<Server port="8005">
  <Service>
    <Connector port="8080"/>
    <Engine name="Catalina">
      <Host name="localhost">
        <!-- <Context path="" docBase="commented"/> -->
        <Context path="" docBase="C:/tomcat/webapps" debug="0" reloadable="true">
          <Resource name="jdbc/test" auth="Container"/>
        </Context>
        <Context path="/other" docBase="C:/tomcat/other" />
        <Context path="/ROOT" docBase="C:/tomcat/named-root" />
      </Host>
    </Engine>
  </Service>
</Server>"#;
        fs::write(home.join("conf/server.xml"), server).unwrap();
        let installed_descriptor = home.join("conf/Catalina/localhost/installed.xml");
        fs::create_dir_all(installed_descriptor.parent().unwrap()).unwrap();
        fs::write(&installed_descriptor, "<Context/>").unwrap();
        fs::create_dir_all(root.join("WebRoot/WEB-INF")).unwrap();
        fs::write(root.join("WebRoot/WEB-INF/web.xml"), "<web-app/>").unwrap();

        let mut c = config();
        for (k, v) in
            [("tomcatHome", "tomcat"), ("deployment", "directory"), ("deploymentPath", "WebRoot"), ("contextPath", "/")]
        {
            c.extras.params.insert(k.into(), v.into());
        }
        let cache = root.join("cache");
        prepare(root, &cache, &mut c).unwrap();

        let base = effective_base_dir(root, &cache, &c).unwrap();
        let patched = fs::read_to_string(base.join("conf/server.xml")).unwrap();
        assert!(patched.contains(r#"<!-- <Context path="" docBase="commented"/> -->"#));
        assert!(!patched.contains("C:/tomcat/webapps"), "default mode should strip inline root Context: {patched}");
        assert!(!patched.contains("jdbc/test"), "nested elements of stripped Context should be removed: {patched}");
        assert!(!patched.contains("C:/tomcat/other"), "default mode should strip all inline Contexts: {patched}");
        assert!(base.join("conf/Catalina/localhost/ROOT.xml").is_file());

        assert!(!base.join("conf/Catalina/localhost/installed.xml").exists());
        assert!(installed_descriptor.is_file());

        // When deployTomcatApps is enabled, keep non-conflicting inline Contexts but still strip conflicting ones.
        c.extras.params.insert("deployTomcatApps".into(), "true".into());
        prepare(root, &cache, &mut c).unwrap();
        let patched_keep = fs::read_to_string(base.join("conf/server.xml")).unwrap();
        assert!(
            !patched_keep.contains("C:/tomcat/webapps"),
            "conflicting inline root Context must still be stripped when deployTomcatApps=true: {patched_keep}"
        );
        assert!(
            patched_keep.contains("C:/tomcat/other"),
            "non-conflicting inline Context should remain when deployTomcatApps=true: {patched_keep}"
        );
        assert!(patched_keep.contains("C:/tomcat/named-root"), "/ROOT is not the root context: {patched_keep}");

        assert!(base.join("conf/Catalina/localhost/installed.xml").is_file());
        assert_eq!(fs::read_to_string(home.join("conf/server.xml")).unwrap(), server);
    }

    #[test]
    fn strips_only_host_context_elements_matching_the_deployment_mode() {
        let xml = r#"<Server>
  <Context docBase="outside-before"/>
  <Host name="first">
    <Context docBase='nested-app' path='a&#x2f;b/'>
      <![CDATA[</Context><Host>]]>
      <Extension><Context docBase="nested-element"/></Extension>
    </Context>
    <!-- <Context path="" docBase="comment"/> -->
    <Context docBase='whitespace-app' path='/a/b '/>
    <Context path="/ROOT" docBase="named-root"/>
    <Extension><Context docBase="custom-extension"/></Extension>
  </Host>
  <Host name='second'><Context docBase='root-app' path=''/></Host>
  <Host name="empty"/>
  <Context docBase="outside-after"/>
  <![CDATA[<Context path="" docBase="cdata"/>]]>
</Server>"#;
        let paths = ["a#b", "ROOT"].map(descriptor_context_path).into();
        let filtered = strip_inline_contexts(xml, InlineContexts::StripConflicting(&paths)).unwrap();
        for removed in ["nested-app", "nested-element", "root-app"] {
            assert!(!filtered.contains(removed), "{filtered}");
        }
        for kept in ["whitespace-app", "named-root"] {
            assert!(filtered.contains(kept), "{filtered}");
        }

        let stripped = strip_inline_contexts(xml, InlineContexts::StripAll).unwrap();
        for removed in ["nested-app", "root-app", "whitespace-app", "named-root"] {
            assert!(!stripped.contains(removed), "{stripped}");
        }
        for result in [filtered, stripped] {
            for kept in [
                r#"<!-- <Context path="" docBase="comment"/> -->"#,
                r#"<![CDATA[<Context path="" docBase="cdata"/>]]>"#,
                "custom-extension",
                "outside-before",
                "outside-after",
            ] {
                assert!(result.contains(kept), "{result}");
            }
        }
    }
}
