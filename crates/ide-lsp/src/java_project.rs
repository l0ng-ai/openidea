//! Java project queries and class-file navigation for servers other than jdtls.

use crate::jdtls::{JavaClasspath, SERVER as JDTLS};
use crate::server::Server;
use crate::types::LibrarySourceOrigin;
use crate::{ErrorKind, LspManager, Target, uri};
use ide_core::{CancellationToken, IdeError, IdeResult, LanguageId};
use serde_json::{Value, json};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// `{ uri, scope: "runtime" | "test" }` → `{ projectRoot, classPaths, modulePaths, jdkHome }`.
const CLASSPATH: &str = "java-analyzer/projectClasspath";
const CLASS_FILE: &str = "java-analyzer/classFile";
const SOURCE_ORIGIN: &str = "java-analyzer/sourceOrigin";
/// Asked on every reveal of a cached library file, Autoscroll from Source included.
const ORIGIN_TIMEOUT: Duration = Duration::from_secs(5);
/// Waiting for the server to start and import the project.
const READY_TIMEOUT: Duration = Duration::from_secs(120);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// Classpath and JDK of a module, as a Java language server other than jdtls computes them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ServerClasspath {
    pub classpath: JavaClasspath,
    pub jdk_home: Option<PathBuf>,
}

impl LspManager {
    /// Whether jdtls serves the Java files of `path`. Without it, launches build with the
    /// build tool and take the classpath from [`Self::java_server_classpath`] or the build model.
    pub fn java_served_by_jdtls(&self, path: &Path) -> bool {
        self.servers_for(&LanguageId::new("java"), path).iter().any(|s| s.name == JDTLS && !s.gave_up())
    }

    /// The java-analyzer executable among the Java servers of `path`, whatever the server is
    /// named in settings: its `dap` subcommand debugs modules jdtls doesn't serve.
    pub fn java_analyzer_binary(&self, path: &Path) -> Option<PathBuf> {
        self.servers_for(&LanguageId::new("java"), path).into_iter().find_map(|s| {
            let binary = binary(&s);
            is_java_analyzer(&binary).then_some(binary)
        })
    }

    /// Resolve a compiled class to the document that the project's Java server opens.
    /// The internal name is only read for disk classes handled by a server other than jdtls.
    pub async fn java_class_file(
        &self,
        path: &Path,
        archive: Option<(PathBuf, String)>,
        internal_name: impl Future<Output = IdeResult<String>>,
    ) -> IdeResult<String> {
        if self.java_served_by_jdtls(&self.project_root) {
            let result = self.jdtls_class_file(path, archive.clone()).await;
            // Starting jdtls can expose a configured fallback.
            if result.is_ok() || self.java_served_by_jdtls(&self.project_root) {
                return result;
            }
        }
        // Use the workspace's server for archives, which can live outside the project.
        let route = if archive.is_some() { &self.project_root } else { path };
        let servers: Vec<_> = self
            .servers_for(&LanguageId::new("java"), route)
            .into_iter()
            .filter(|s| s.name != JDTLS && !s.gave_up())
            .collect();
        if servers.is_empty() {
            return self.jdtls_class_file(path, archive).await;
        }
        for server in &servers {
            self.ensure_started(server);
            let Some(run) = server.wait_ready(READY_TIMEOUT).await else { continue };
            if run.caps.read().raw["experimental"][CLASS_FILE] != true {
                continue;
            }
            let params = match archive {
                Some((jar, entry)) => json!({ "archive": uri::path_to_uri_string(&jar), "entry": entry }),
                None => disk_class_params(path, &internal_name.await?),
            };
            let target = Target::new(server.clone(), run);
            let result: Option<ClassFileDocument> =
                self.call(&target, CLASS_FILE, params, None, REQUEST_TIMEOUT).await?;
            let doc = result
                .ok_or_else(|| IdeError::not_found(format!("{} could not resolve {}", server.name, path.display())))?;
            // Go-to-definition also opens these materialized file URIs as ordinary editor paths.
            return uri::uri_to_path(&doc.uri)
                .map(|path| path.to_string_lossy().into_owned())
                .ok_or_else(|| IdeError::new(ErrorKind::Protocol, format!("{CLASS_FILE}: expected a file URI")));
        }
        Err(crate::unsupported(&servers, "Java class-file resolution"))
    }

    /// The archive entry behind a library file that a running java-analyzer materialized in its
    /// cache. `None` when no running server advertises the request or the file isn't in its cache.
    pub async fn java_source_origin(&self, path: &Path) -> IdeResult<Option<LibrarySourceOrigin>> {
        // The cache lies outside every server's root: ask the running instances that advertise
        // the request, without routing (which may create an instance for the path).
        let running: Vec<_> = self
            .servers
            .lock()
            .iter()
            .filter_map(|s| s.running().map(|run| (s.clone(), run)))
            .filter(|(_, run)| run.caps.read().raw["experimental"][SOURCE_ORIGIN] == true)
            .collect();
        for (server, run) in running {
            let target = Target::new(server, run);
            let params = json!({ "uri": uri::path_to_uri_string(path) });
            // Another instance (a different module's server) may have materialized the file.
            let origin = match self
                .call::<_, Option<RawSourceOrigin>>(&target, SOURCE_ORIGIN, params, None, ORIGIN_TIMEOUT)
                .await
            {
                Ok(Some(origin)) => origin,
                Ok(None) => continue,
                Err(e) => {
                    tracing::debug!(server = target.server.name, "{SOURCE_ORIGIN}: {e}");
                    continue;
                }
            };
            let file = |u: &str| {
                uri::uri_to_path(u).map(|p| p.to_string_lossy().into_owned()).ok_or_else(|| {
                    IdeError::new(ErrorKind::Protocol, format!("{SOURCE_ORIGIN}: expected a file URI, got {u}"))
                })
            };
            return Ok(Some(LibrarySourceOrigin {
                archive: file(&origin.archive)?,
                entry: origin.entry,
                binary_archive: origin.binary_archive.as_deref().map(file).transpose()?,
            }));
        }
        Ok(None)
    }

    /// Runtime (`test == false`) or test classpath of the module at `path` from the first
    /// Java server other than jdtls. `None` when there is none or it doesn't support the query.
    pub async fn java_server_classpath(
        &self,
        path: &Path,
        test: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<ServerClasspath>> {
        let Some(server) =
            self.servers_for(&LanguageId::new("java"), path).into_iter().find(|s| s.name != JDTLS && !s.gave_up())
        else {
            return Ok(None);
        };
        self.ensure_started(&server);
        let Some(run) = crate::jdtls::cancellable_wait(cancel, server.wait_ready(READY_TIMEOUT)).await? else {
            tracing::debug!(server = server.name, "Java server not ready; no classpath from it");
            return Ok(None);
        };
        let params = json!({
            "uri": crate::uri::path_to_uri_string(path),
            "scope": if test { "test" } else { "runtime" },
        });
        let request = run.peer.request::<Value, Value>(CLASSPATH, params, Some(cancel.clone()));
        match tokio::time::timeout(REQUEST_TIMEOUT, request).await {
            Ok(Ok(v)) => Ok(parse(&v)),
            Ok(Err(ide_jsonrpc::RpcError::Server { code: ide_jsonrpc::codes::METHOD_NOT_FOUND, .. })) => Ok(None),
            Ok(Err(e)) if cancel.is_cancelled() => {
                tracing::debug!("{CLASSPATH}: {e}");
                Err(IdeError::cancelled())
            }
            Ok(Err(e)) => Err(crate::rpc_err(&server.name, CLASSPATH, e)),
            Err(_) => Err(IdeError::unavailable(format!(
                "{}: {CLASSPATH} timed out after {} s",
                server.name,
                REQUEST_TIMEOUT.as_secs()
            ))),
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSourceOrigin {
    archive: String,
    entry: String,
    binary_archive: Option<String>,
}

#[derive(serde::Deserialize)]
struct ClassFileDocument {
    uri: String,
}

fn disk_class_params(path: &Path, name: &str) -> Value {
    let entry = format!("{name}.class");
    // Supplying the output directory disambiguates classes with the same name in different modules.
    if path.ends_with(&entry)
        && let Some(output) = path.ancestors().nth(Path::new(&entry).components().count())
        && !output.as_os_str().is_empty()
    {
        json!({ "archive": uri::path_to_uri_string(output), "entry": entry })
    } else {
        json!({ "binaryName": name.replace('/', ".") })
    }
}

/// `None` for a `null` answer (the server has no module for the path).
fn parse(v: &Value) -> Option<ServerClasspath> {
    if v.is_null() {
        return None;
    }
    let strings = |key: &str| -> Vec<String> {
        v.get(key)
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default()
    };
    let path = |key: &str| v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(PathBuf::from);
    Some(ServerClasspath {
        classpath: JavaClasspath {
            project_root: path("projectRoot").map(Into::into),
            class_paths: strings("classPaths"),
            module_paths: strings("modulePaths"),
        },
        jdk_home: path("jdkHome"),
    })
}

fn binary(server: &Server) -> PathBuf {
    server.resolved_binary.read().clone().unwrap_or_else(|| server.effective_config().command.into())
}

/// Whether the server tells when it imported the project. java-analyzer, which a user may
/// configure under jdtls' name, does not.
pub(crate) fn reports_import(server: &Server) -> bool {
    server.name == JDTLS && !is_java_analyzer(&binary(server))
}

/// `java-analyzer` or `java-analyzer.exe`, wherever it is installed.
fn is_java_analyzer(binary: &Path) -> bool {
    binary.file_stem().is_some_and(|stem| stem == "java-analyzer")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::Conn;
    use ide_core::event::ServerStatus;
    use ide_language::LanguageRegistry;
    use std::sync::Arc;

    #[test]
    fn missing_jdtls_leaves_java_analyzer_to_serve_the_module() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        let manager =
            LspManager::new(root.to_path_buf(), Arc::new(LanguageRegistry::load(None).unwrap()), Arc::new(|_| {}));
        assert!(manager.java_served_by_jdtls(root));
        assert!(manager.java_analyzer_binary(root).is_none());

        let jdtls = manager.servers_for(&LanguageId::new("java"), root).into_iter().find(|s| s.name == JDTLS).unwrap();
        let generation = jdtls.begin_start().unwrap();
        assert!(jdtls.fail_start(generation, Conn::Missing, manager.sink(), ServerStatus::Missing, None));

        assert!(!manager.java_served_by_jdtls(root));
        assert_eq!(manager.java_analyzer_binary(root).as_deref(), Some(Path::new("java-analyzer")));
    }

    #[test]
    fn recognises_java_analyzer_by_its_executable() {
        assert!(is_java_analyzer(Path::new("/src/java-analyzer/target/release/java-analyzer")));
        assert!(is_java_analyzer(Path::new("java-analyzer")));
        assert!(is_java_analyzer(Path::new("/tools/java-analyzer.exe")));
        assert!(!is_java_analyzer(Path::new("/opt/jdtls/bin/jdtls")));
        assert!(!is_java_analyzer(Path::new("/opt/java-analyzer/bin/start.sh")));
    }

    /// Nothing waits for the import of a server that never reports it.
    #[test]
    fn java_analyzer_under_jdtls_name_is_not_waited_for() {
        let server = |name: &str, command: &str| {
            let config = toml::from_str(&format!("name = \"{name}\"\ncommand = \"{command}\"")).unwrap();
            Server::new(config, PathBuf::from("/p"), LanguageId::new("java"))
        };
        assert!(reports_import(&server("jdtls", "jdtls")));
        assert!(!reports_import(&server("jdtls", "/tools/java-analyzer")));
        assert!(!reports_import(&server("java-analyzer", "java-analyzer")));
    }

    #[test]
    fn parses_a_classpath_answer() {
        let v = json!({
            "projectRoot": "/p/app",
            "classPaths": ["/p/app/target/classes", "/m2/a.jar"],
            "modulePaths": [],
            "outputDirs": ["/p/app/target/classes"],
            "jdkHome": "/jdk",
            "languageLevel": 17,
        });
        let cp = parse(&v).unwrap();
        assert_eq!(cp.classpath.class_paths, ["/p/app/target/classes", "/m2/a.jar"]);
        assert!(cp.classpath.module_paths.is_empty());
        assert_eq!(cp.classpath.project_root, Some(PathBuf::from("/p/app").into()));
        assert_eq!(cp.jdk_home, Some(PathBuf::from("/jdk")));
    }

    #[test]
    fn a_null_answer_has_no_classpath() {
        assert_eq!(parse(&Value::Null), None);
        assert_eq!(parse(&json!({ "classPaths": [], "jdkHome": "" })).unwrap().jdk_home, None);
    }
}
