//! Java project queries and class-file navigation for servers other than jdtls.

use crate::jdtls::{JavaClasspath, SERVER as JDTLS};
use crate::library_source;
use crate::server::{Running, Server};
use crate::types::LibrarySourceOrigin;
use crate::{ErrorKind, LspManager, Target, uri};
use ide_core::ipc_path::to_ipc;
use ide_core::{CancellationToken, IdeError, IdeResult, LanguageId, Location, Pos};
use ide_language::LanguageServerConfig;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// `{ uri, scope: "runtime" | "test" }` → `{ projectRoot, classPaths, modulePaths, jdkHome }`.
const CLASSPATH: &str = "java-analyzer/projectClasspath";
const CLASS_FILE: &str = "java-analyzer/classFile";
const SOURCE_ORIGIN: &str = "java-analyzer/sourceOrigin";
const ATTACH_SOURCES: &str = "java-analyzer/attachSources";
const REPLACE_LIBRARIES: &str = "java-analyzer/replaceLibraries";
/// Where java-analyzer's configuration carries the Project Structure libraries: it takes them
/// through [`REPLACE_LIBRARIES`], not as settings (which it ignores). Written by
/// `ide_sdk::apply::configure_java_analyzer_libraries`.
const LIBRARIES_SETTING: &str = "/openidea/libraries";
const MODULES_SETTING: &str = "/openidea/modules";

/// java-analyzer's explicit Gradle reload, advertised in `capabilities.experimental`: the
/// server reruns Gradle for the given build roots, overwrites their disk cache and re-imports.
const GRADLE_RELOAD: &str = "java-analyzer/gradleReload";

/// The root of the Gradle build that `file` belongs to: the nearest folder with a
/// `settings.gradle(.kts)`, else the file's own for a single project. `None` when it is not a
/// Gradle build file. All modules of a build share one root, and Gradle runs once for it.
fn gradle_build_root(file: &Path) -> Option<PathBuf> {
    let name = file.file_name()?.to_str()?;
    if !name.ends_with(".gradle") && !name.ends_with(".gradle.kts") {
        return None;
    }
    let dir = file.parent()?;
    let is_root = |dir: &&Path| ["settings.gradle", "settings.gradle.kts"].iter().any(|name| dir.join(name).is_file());
    Some(dir.ancestors().find(is_root).unwrap_or(dir).to_path_buf())
}

/// Reruns Gradle for the reload's build roots on a server that announces [`GRADLE_RELOAD`]. The
/// server overwrites the roots' disk cache with the fresh model and re-imports; Gradle failures
/// keep the previous model and are reported per root in the result.
async fn reload_gradle_projects(run: Running, roots: BTreeSet<PathBuf>) {
    let outcomes = match run.peer.request::<_, Vec<Value>>(GRADLE_RELOAD, json!({ "roots": roots }), None).await {
        Ok(outcomes) => outcomes,
        Err(e) => {
            tracing::debug!("java-analyzer: {GRADLE_RELOAD}: {e}");
            return;
        }
    };
    for outcome in outcomes {
        if let Some(message) = outcome["message"].as_str() {
            tracing::warn!("java-analyzer: Gradle reload of {}: {message}", outcome["root"]);
        }
    }
}

fn java_libraries(cfg: &LanguageServerConfig) -> Option<&Value> {
    cfg.settings.as_ref()?.pointer(LIBRARIES_SETTING)
}

fn library_snapshot_fits(roots: usize, libraries: &Value) -> bool {
    const MAX_LIBRARY_BYTES: usize = 16 * 1024 * 1024;
    serde_json::to_vec(libraries).is_ok_and(|list| list.len().saturating_mul(roots) <= MAX_LIBRARY_BYTES)
}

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

/// With a root POM java-analyzer only follows that reactor. Keep the other builds
/// as separate workspace folders on the same server.
pub(crate) fn nested_builds(
    root: &Path,
    linked: &[PathBuf],
    excludes: ide_vfs::ExcludeMatcher,
    cancel: &CancellationToken,
) -> Vec<PathBuf> {
    use ide_core::project_roots::{SEARCH_DEPTH, is_linked_worktree, is_skipped_dir};

    if !root.join("pom.xml").is_file() {
        return Vec::new();
    }
    let mut walker = ignore::WalkBuilder::new(root);
    let base = root.to_owned();
    walker.max_depth(Some(SEARCH_DEPTH + 1)).require_git(false).filter_entry(move |entry| {
        entry.depth() == 0
            || !entry.file_type().is_some_and(|ty| ty.is_dir())
            || (entry.file_name() != "src"
                && !is_skipped_dir(&entry.file_name().to_string_lossy())
                && !entry.path().strip_prefix(&base).is_ok_and(|rel| excludes.is_excluded(rel))
                && !is_linked_worktree(entry.path()))
    });
    let mut modules = HashSet::new();
    let mut builds = Vec::new();
    for entry in walker.build().take(50_000).flatten() {
        if cancel.is_cancelled() {
            return Vec::new();
        }
        if !entry.file_type().is_some_and(|ty| ty.is_file()) {
            continue;
        }
        let Some(dir) = entry.path().parent() else { continue };
        match entry.file_name().to_str() {
            Some("pom.xml") => collect_modules(dir, &mut modules),
            // Respect the host's Gradle discovery and explicit unlinking.
            Some("settings.gradle" | "settings.gradle.kts") if linked.iter().any(|path| path == dir) => {}
            _ => continue,
        }
        if dir != root {
            builds.push(dir.to_owned());
        }
    }
    builds.retain(|dir| !modules.contains(dir));
    builds.sort();
    builds.dedup();
    builds
}

fn collect_modules(dir: &Path, modules: &mut HashSet<PathBuf>) {
    let pom = dir.join("pom.xml");
    if !pom.metadata().is_ok_and(|m| m.len() <= 2 * 1024 * 1024) {
        return;
    }
    let Ok(xml) = std::fs::read_to_string(pom) else { return };
    let Ok(doc) = roxmltree::Document::parse(&xml) else { return };
    for group in doc.descendants().filter(|n| n.has_tag_name("modules") || n.has_tag_name("subprojects")) {
        if !group.parent().is_some_and(|p| p.has_tag_name("project") || p.has_tag_name("profile")) {
            continue;
        }
        for node in group.children().filter(|n| n.has_tag_name("module") || n.has_tag_name("subproject")) {
            if let Some(name) = node.text() {
                let path = ide_core::project_roots::resolve(dir, Path::new(name.trim()));
                modules.insert(if path.ends_with("pom.xml") { path.parent().unwrap().to_owned() } else { path });
            }
        }
    }
}

impl LspManager {
    pub fn java_classpath_revision(&self) -> u64 {
        self.java_classpath_revision.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub(crate) fn refresh_java_libraries(&self, server: &Server) {
        self.java_classpath_revision.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.sink().emit(ide_core::IdeEvent::LspRefresh {
            server: server.id,
            kind: ide_core::event::LspRefreshKind::JavaClasspath,
        });
    }

    /// Takes the test classpaths (including main) of modules already imported by a running
    /// Java server. External Libraries must never start a server or wait for an import.
    pub async fn imported_java_libraries(
        &self,
        modules: Vec<PathBuf>,
        cancel: &CancellationToken,
    ) -> HashMap<PathBuf, Vec<PathBuf>> {
        use futures::StreamExt;
        if modules.is_empty() || cancel.is_cancelled() {
            return HashMap::new();
        }
        let servers = self.servers.lock().clone();
        let ready: Vec<_> = servers
            .into_iter()
            .filter_map(|server| {
                let run = server.running()?;
                if !server.java_ready(run.generation) {
                    return None;
                }
                let jdt = reports_import(&server);
                if !(jdt || is_java_analyzer_server(&server)) {
                    return None;
                }
                Some((self.server_workspace_roots(&server), run, jdt))
            })
            .collect();
        let mut result = HashMap::new();
        let requests = modules.into_iter().filter_map(|module| {
            let (_, run, jdt) = ready
                .iter()
                .filter_map(|(roots, run, jdt)| {
                    let depth =
                        roots.iter().filter(|root| module.starts_with(root)).map(|p| p.components().count()).max()?;
                    Some((depth, run, *jdt))
                })
                .max_by_key(|(depth, _, _)| *depth)?;
            let run = run.clone();
            let cancel = cancel.clone();
            Some(async move {
                let (method, args) = if jdt {
                    (
                        "workspace/executeCommand",
                        json!({"command": "java.project.getClasspaths", "arguments": crate::jdtls::classpath_arguments(&module, true)}),
                    )
                } else {
                    (CLASSPATH, classpath_params(&module, true))
                };
                let reply = run.peer.request::<_, Value>(method, args, Some(cancel)).await.ok()?;
                let cp = if jdt { crate::jdtls::parse_classpaths(&reply) } else { parse(&reply)?.classpath };
                let jars = cp.class_paths.into_iter().chain(cp.module_paths).map(PathBuf::from).collect();
                Some((module, jars))
            })
        });
        let mut pending = futures::stream::iter(requests).buffer_unordered(4);
        // The first JDT LS classpath can wait on build jobs even after ServiceReady.
        // Share the regular classpath timeout across all modules.
        let deadline = tokio::time::Instant::now() + REQUEST_TIMEOUT;
        while !cancel.is_cancelled() {
            let Ok(Some(answer)) = tokio::time::timeout_at(deadline, pending.next()).await else { break };
            result.extend(answer);
        }
        result
    }

    /// Whether jdtls serves the Java files of `path`. Without it, launches build with the
    /// build tool and take the classpath from [`Self::java_server_classpath`] or the build model.
    pub fn java_served_by_jdtls(&self, path: &Path) -> bool {
        self.servers_for(&LanguageId::new("java"), path).iter().any(|s| s.name == JDTLS && !s.gave_up())
    }

    /// The java-analyzer executable among the Java servers of `path`, whatever the server is
    /// named in settings: its `dap` subcommand debugs modules jdtls doesn't serve.
    pub fn java_analyzer_binary(&self, path: &Path) -> Option<PathBuf> {
        self.java_analyzer(path).map(|server| binary(&server))
    }

    /// Resolve the fallback before a cold Debug or Attach commits to an adapter.
    pub async fn java_debug_uses_analyzer(self: &Arc<Self>, path: &Path) -> IdeResult<bool> {
        if self.java_served_by_jdtls(path) {
            return Ok(false);
        }
        // Again when linking its project replaced the server meanwhile: the one that took over decides.
        for _ in 0..3 {
            let Some(analyzer) = self.java_analyzer(path) else { return Ok(false) };
            if analyzer.gave_up() || analyzer.resolved_binary.read().is_some() {
                break;
            }
            let manager = self.clone();
            let probe = analyzer.clone();
            let available = tokio::task::spawn_blocking(move || {
                manager.launcher.available(&manager.configured(&probe), &probe.root)
            })
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?;
            if available {
                break;
            }
            // Let normal startup publish Missing and expose jdtls. When the
            // executable is installed, Debug needn't wait for an LSP import.
            self.ensure_started(&analyzer);
            analyzer.wait_ready(READY_TIMEOUT).await;
            if self.servers.lock().iter().any(|s| s.id == analyzer.id) {
                break;
            }
        }
        Ok(!self.java_served_by_jdtls(path))
    }

    fn java_analyzer(&self, path: &Path) -> Option<Arc<Server>> {
        self.servers_for(&LanguageId::new("java"), path).into_iter().find(|server| is_java_analyzer(&binary(server)))
    }

    /// Re-imports projects on java-analyzer even when their build files did not change, as
    /// [`Self::java_update_project_configs`] does on jdtls. A server that announces
    /// [`GRADLE_RELOAD`] reruns Gradle for the builds of `files`. For Maven, and on other
    /// servers, `files` are reported as changed: it re-imports when a build file it watches does.
    pub fn java_analyzer_reimport(&self, files: &[PathBuf]) {
        let java = LanguageId::new("java");
        let mut targets: HashMap<_, (Running, Vec<Value>, BTreeSet<PathBuf>)> = HashMap::new();
        for file in files {
            for server in self.servers_for(&java, file) {
                if is_java_analyzer(&binary(&server))
                    && let Some(run) = server.running()
                {
                    let reloads = run.caps.read().raw["experimental"][GRADLE_RELOAD] == true;
                    let (_, changes, roots) =
                        targets.entry(server.id).or_insert_with(|| (run, vec![], BTreeSet::new()));
                    match gradle_build_root(file).filter(|_| reloads) {
                        Some(root) => {
                            roots.insert(root);
                        }
                        None => changes.push(json!({ "uri": uri::path_to_uri(file), "type": 2 })),
                    }
                }
            }
        }
        for (run, changes, roots) in targets.into_values() {
            if !changes.is_empty()
                && let Err(e) = run.peer.notify("workspace/didChangeWatchedFiles", json!({ "changes": changes }))
            {
                tracing::debug!("java-analyzer: didChangeWatchedFiles: {e}");
            }
            if !roots.is_empty() {
                // Gradle can run for tens of seconds; the reload finishes in the background.
                tokio::spawn(reload_gradle_projects(run, roots));
            }
        }
    }

    /// Where jdtls is looked up for a class file: the project root, unless jdtls doesn't serve it
    /// (a root without a build file) and the class is on disk in the project, then its module.
    pub(crate) fn jdtls_class_route<'a>(&'a self, path: &'a Path, archive: bool) -> &'a Path {
        if archive || !path.starts_with(&self.project_root) || self.java_served_by_jdtls(&self.project_root) {
            &self.project_root
        } else {
            path
        }
    }

    /// Resolve a compiled class to the document that the project's Java server opens.
    /// The internal name is only read for disk classes handled by a server other than jdtls.
    pub async fn java_class_file(
        &self,
        path: &Path,
        archive: Option<(PathBuf, String)>,
        internal_name: impl Future<Output = IdeResult<String>>,
    ) -> IdeResult<String> {
        let jdtls_route = self.jdtls_class_route(path, archive.is_some());
        if self.java_served_by_jdtls(jdtls_route) {
            let result = self.jdtls_class_file(path, archive.clone()).await;
            // Starting jdtls can expose a configured fallback.
            if result.is_ok() || self.java_served_by_jdtls(jdtls_route) {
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
            // The UI compares path strings (`fileKey`), and sessions restore `/`-separated paths,
            // so return the same IPC spelling as every other backend path. A native `C:\...`
            // here would open the same source twice after a restart.
            return resolved_class_file_path(&doc.uri);
        }
        // A preferred server found missing only now exposes the jdtls fallback.
        if self.java_served_by_jdtls(jdtls_route) {
            return self.jdtls_class_file(path, archive).await;
        }
        Err(crate::unsupported(&servers, "Java class-file resolution"))
    }

    /// The document the project's Java server shows for source `entry` of the library archive
    /// `sources` (a JDK's `src.zip`, a `-sources.jar`): the entry itself is a file no server knows.
    /// With it, the `src.zip` it is from when the server uses another JDK than the one asked for.
    /// Not found for a source without a class of its name, when the server takes that class from
    /// another library, which may be another version, and when its text is not the entry's: the
    /// class of another JDK version, or one decompiled for want of its source, would show other
    /// code than the file opened, which then opens as itself, read-only and without navigation.
    pub async fn java_library_source(&self, sources: &Path, entry: &str) -> IdeResult<(String, Option<PathBuf>)> {
        let found = self.server_library_source(sources, entry).await?;
        if self.shows_library_source(&found.0, sources, entry).await {
            Ok(found)
        } else {
            let path = ide_vfs::archive_entry_path(sources, entry);
            Err(IdeError::not_found(format!("the Java server shows other text for {}", path.display())))
        }
    }

    /// Whether the server's document `doc` (a path or a `jdt://` URI) has the text of `entry` in
    /// `sources`, whatever the line ends and byte order mark.
    async fn shows_library_source(&self, doc: &str, sources: &Path, entry: &str) -> bool {
        let Some(source) = library_source::read_entry(sources, entry, None) else { return false };
        let shown = if Path::new(doc).is_absolute() {
            ide_vfs::load_text(Path::new(doc)).ok().filter(|t| !t.binary).map(|t| t.text)
        } else {
            self.virtual_document(doc).await.ok().map(|d| d.text)
        };
        let normal = |text: &str| text.trim_start_matches('\u{feff}').replace("\r\n", "\n");
        shown.is_some_and(|shown| normal(&shown) == normal(&source.text))
    }

    /// [`Self::java_library_source`] whatever the text of the server's document.
    async fn server_library_source(&self, sources: &Path, entry: &str) -> IdeResult<(String, Option<PathBuf>)> {
        let path = ide_vfs::archive_entry_path(sources, entry);
        let not_found = || IdeError::not_found(format!("no Java server document for {}", path.display()));
        let class = source_class_entry(entry).ok_or_else(not_found)?;
        let unused_name = || async { Err(IdeError::internal("an archive class has no file to read")) };
        let is_jdk = |archive: &Path| archive.ends_with("src.zip");
        let archives = crate::library_source::binary_archives(sources);
        for archive in &archives {
            let found = self.java_class_file(&path, Some((archive.clone(), class.clone())), unused_name()).await;
            let Ok(doc) = found else { continue };
            // jdtls matched the archive; java-analyzer looks classes up by name only.
            if !Path::new(&doc).is_absolute() {
                return Ok((doc, None));
            }
            let origin = self.java_source_origin(Path::new(&doc)).await?.ok_or_else(not_found)?;
            let origin = PathBuf::from(origin.archive);
            return if origin == ide_core::canonicalize(sources).unwrap_or_else(|_| sources.to_owned()) {
                Ok((doc, None))
            } else if is_jdk(sources) && is_jdk(&origin) {
                Ok((doc, Some(origin)))
            } else {
                Err(not_found())
            };
        }
        if is_jdk(sources) && self.java_served_by_jdtls(&self.project_root) {
            for archive in archives {
                if let Ok(uri) = self.archive_class(archive, class.clone(), true).await {
                    let jdk = crate::virtual_doc::jdt_archive(&uri);
                    return Ok((uri, jdk.map(|jar| Path::new(&jar).with_file_name("src.zip"))));
                }
            }
        }
        Err(not_found())
    }

    /// Raw `java-analyzer/sourceOrigin` answer and the running instance that owns `path`.
    async fn raw_java_source_origin(&self, path: &Path) -> IdeResult<Option<(Arc<Server>, Running, RawSourceOrigin)>> {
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
            let target = Target::new(server.clone(), run.clone());
            let params = json!({ "uri": uri::path_to_uri_string(path) });
            // Another instance (a different module's server) may have materialized the file.
            match self.call::<_, Option<RawSourceOrigin>>(&target, SOURCE_ORIGIN, params, None, ORIGIN_TIMEOUT).await {
                Ok(Some(origin)) => return Ok(Some((server, run, origin))),
                Ok(None) => continue,
                Err(e) => {
                    tracing::debug!(server = target.server.name, "{SOURCE_ORIGIN}: {e}");
                    continue;
                }
            }
        }
        Ok(None)
    }

    /// The archive entry behind a library file that a running java-analyzer materialized in its
    /// cache. `None` when no running server advertises the request or the file isn't in its cache.
    pub async fn java_source_origin(&self, path: &Path) -> IdeResult<Option<LibrarySourceOrigin>> {
        let Some((_, _, origin)) = self.raw_java_source_origin(path).await? else {
            return Ok(None);
        };
        let parse_uri = |u: &str| {
            uri::uri_to_path(u).ok_or_else(|| {
                IdeError::new(ErrorKind::Protocol, format!("{SOURCE_ORIGIN}: expected a file URI, got {u}"))
            })
        };
        let archive = parse_uri(&origin.archive)?;
        let binary_archive = origin.binary_archive.as_deref().map(parse_uri).transpose()?;
        let (archive, binary_archive) = tokio::task::spawn_blocking(move || {
            let norm = |p: PathBuf| ide_core::canonicalize(&p).unwrap_or(p).to_string_lossy().into_owned();
            (norm(archive), binary_archive.map(norm))
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?;
        Ok(Some(LibrarySourceOrigin { archive, entry: origin.entry, binary_archive, decompiled: origin.decompiled }))
    }

    /// Replaces the remembered `java-analyzer/attachSources` bindings (loaded from project cache).
    pub fn set_java_source_attachments(&self, attachments: HashMap<PathBuf, PathBuf>) {
        *self.attached_java_sources.lock() = attachments;
    }

    /// Remembered `java-analyzer/attachSources` bindings (binary jar → sources archive).
    pub fn java_source_attachments(&self) -> HashMap<PathBuf, PathBuf> {
        self.attached_java_sources.lock().clone()
    }

    /// Sends a java-analyzer the libraries of its configuration when they differ from `previous`
    /// (`None` for a new instance). The request is a full snapshot, so an empty one withdraws them.
    pub(crate) fn send_java_libraries(&self, server: &Server, run: &Running, previous: Option<&LanguageServerConfig>) {
        if server.name != "java-analyzer" {
            return;
        }
        let config = server.instance_config();
        let libraries = java_libraries(&config);
        if libraries == previous.and_then(java_libraries) {
            return;
        }
        let mut roots = Vec::new();
        if libraries.is_some() {
            roots = self.server_workspace_roots(server);
            let modules = config.settings.as_ref().and_then(|s| s.pointer(MODULES_SETTING));
            roots.extend(
                modules.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(PathBuf::from),
            );
            roots.sort();
            roots.dedup();
        }
        let peer = run.peer.clone();
        // The server answers after import. Build the snapshot off the reconfiguration path.
        self.runtime.spawn(async move {
            #[derive(serde::Serialize)]
            struct Project<'a> {
                uri: String,
                libraries: &'a Value,
            }
            #[derive(serde::Serialize)]
            struct Snapshot<'a> {
                projects: Vec<Project<'a>>,
            }
            let libraries = java_libraries(&config).unwrap_or(&Value::Null);
            // Each module needs the entire list. Bound the product before JSON-RPC expands it.
            if !library_snapshot_fits(roots.len(), libraries) {
                tracing::warn!("java-analyzer: Project Structure libraries exceed the snapshot size limit");
                return;
            }
            let projects = roots.iter().map(|root| Project { uri: uri::path_to_uri_string(root), libraries }).collect();
            if let Err(e) = peer.request::<_, Value>(REPLACE_LIBRARIES, Snapshot { projects }, None).await {
                tracing::warn!("java-analyzer: Project Structure libraries were not applied: {e}");
            }
        });
    }

    /// Re-attaches remembered custom source archives before a java-analyzer instance is announced
    /// ready, and notifies the replay hook when any stubs may have been rewritten on disk.
    pub(crate) async fn replay_java_source_attachments(&self, server: &Arc<Server>, run: &Running) {
        if run.caps.read().raw["experimental"][ATTACH_SOURCES] != true {
            return;
        }
        let entries: Vec<(PathBuf, PathBuf)> =
            self.attached_java_sources.lock().iter().map(|(jar, src)| (jar.clone(), src.clone())).collect();
        if entries.is_empty() {
            return;
        }
        let target = Target::new(server.clone(), run.clone());
        let mut replayed = false;
        for (archive, sources) in entries {
            if !tokio::fs::metadata(&sources).await.is_ok_and(|m| m.is_file()) {
                continue;
            }
            let params = json!({
                "archive": uri::path_to_uri_string(&archive),
                "sources": uri::path_to_uri_string(&sources),
            });
            match self.call::<_, AttachSourcesResult>(&target, ATTACH_SOURCES, params, None, REQUEST_TIMEOUT).await {
                Ok(result) => replayed |= result.attached,
                Err(e) => tracing::debug!(server = target.server.name, "{ATTACH_SOURCES} replay: {e}"),
            }
        }
        let hook = replayed.then(|| self.java_sources_replayed_hook.read().clone()).flatten();
        if let Some(hook) = hook {
            let _ = tokio::task::spawn_blocking(move || hook()).await;
        }
    }

    /// Attaches `sources` (or a local `-sources.jar` when `None`) to the jar behind a cached
    /// java-analyzer file. Returns the same path at the declaration matching the caret's symbol
    /// once the stub has been replaced in place, or `None` if no sources were attached for it.
    pub async fn java_attach_library_sources(
        &self,
        path: &Path,
        sources: Option<PathBuf>,
        pos: Pos,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<(Location, PathBuf, PathBuf)>> {
        let Some((server, run, origin)) = self.raw_java_source_origin(path).await? else {
            return Ok(None);
        };
        if run.caps.read().raw["experimental"][ATTACH_SOURCES] != true {
            return Err(crate::unsupported(&[server], "Java source attachment"));
        }
        let raw_jar = raw_binary_jar(&origin).ok_or_else(|| IdeError::invalid("not a library jar class"))?;
        let name = read_identifier_at(path, pos).await;
        let params = match &sources {
            Some(src) => json!({
                "archive": uri::path_to_uri_string(&raw_jar),
                "sources": uri::path_to_uri_string(src),
            }),
            None => json!({ "archive": uri::path_to_uri_string(&raw_jar) }),
        };
        let target = Target::new(server, run);
        let result: AttachSourcesResult =
            self.call(&target, ATTACH_SOURCES, params, Some(cancel), REQUEST_TIMEOUT).await?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !result.attached {
            return Ok(None);
        }
        let attached_sources = result
            .sources
            .as_deref()
            .and_then(uri::uri_to_path)
            .or(sources)
            .ok_or_else(|| IdeError::new(ErrorKind::Protocol, format!("{ATTACH_SOURCES}: missing sources URI")))?;
        // Confirm the stub was actually replaced (a chosen archive may not contain this class).
        let updated = self
            .call::<_, Option<RawSourceOrigin>>(
                &target,
                SOURCE_ORIGIN,
                json!({ "uri": uri::path_to_uri_string(path) }),
                Some(cancel),
                ORIGIN_TIMEOUT,
            )
            .await?;
        if updated.is_none_or(|o| o.decompiled) {
            return Ok(None);
        }
        self.attached_java_sources.lock().insert(raw_jar.clone(), attached_sources.clone());
        let target_path = path.to_path_buf();
        let range = tokio::task::spawn_blocking(move || {
            let text = std::fs::read_to_string(&target_path).ok()?;
            name.as_deref().map(|n| library_source::declaration_range(&text, n))
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
        .unwrap_or_default();
        Ok(Some((Location { path: path.to_path_buf().into(), uri: None, range }, raw_jar, attached_sources)))
    }

    /// Runtime (`test == false`) or test classpath of the module at `path` from the first
    /// Java server other than jdtls. `None` when there is none or it doesn't support the query.
    pub async fn java_server_classpath(
        &self,
        path: &Path,
        test: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<ServerClasspath>> {
        let deadline = tokio::time::Instant::now() + READY_TIMEOUT;
        let mut waits = 0;
        let (server, run) = loop {
            let Some(server) =
                self.servers_for(&LanguageId::new("java"), path).into_iter().find(|s| s.name != JDTLS && !s.gave_up())
            else {
                return Ok(None);
            };
            self.ensure_started(&server);
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if let Some(run) = crate::jdtls::cancellable_wait(cancel, server.wait_ready(left)).await? {
                break (server, run);
            }
            // Linking its project replaced it while it started: wait for the one that took over.
            // A server whose folder is gone is dropped on every start: nothing takes over.
            waits += 1;
            if waits == 3 || !server.root.is_dir() || self.servers.lock().iter().any(|s| s.id == server.id) {
                tracing::debug!(server = server.name, "Java server not ready; no classpath from it");
                return Ok(None);
            }
        };
        let params = classpath_params(path, test);
        let request = run.peer.request::<Value, Value>(CLASSPATH, params, Some(cancel.clone()));
        match tokio::time::timeout(REQUEST_TIMEOUT, request).await {
            Ok(Ok(v)) => Ok(parse(&v)),
            Ok(Err(ide_jsonrpc::RpcError::Server { code: ide_jsonrpc::codes::METHOD_NOT_FOUND, .. })) => Ok(None),
            Ok(Err(e)) if cancel.is_cancelled() => {
                tracing::debug!("{CLASSPATH}: {e}");
                Err(IdeError::cancelled())
            }
            Ok(Err(ide_jsonrpc::RpcError::Server { message, .. })) if no_module_for_path(&message) => {
                tracing::debug!("{CLASSPATH}: {message}; resolving the classpath from the build model");
                Ok(None)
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
    #[serde(default)]
    decompiled: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachSourcesResult {
    attached: bool,
    sources: Option<String>,
}

fn raw_binary_jar(origin: &RawSourceOrigin) -> Option<PathBuf> {
    let raw = origin.binary_archive.as_deref().unwrap_or(&origin.archive);
    let path = uri::uri_to_path(raw)?;
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("jar")).then_some(path)
}

async fn read_identifier_at(path: &Path, pos: Pos) -> Option<String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let text = std::fs::read_to_string(&path).ok()?;
        let line = text.lines().nth(pos.line as usize)?;
        library_source::identifier_at(line, pos.col).map(str::to_owned)
    })
    .await
    .ok()
    .flatten()
}

#[derive(serde::Deserialize)]
struct ClassFileDocument {
    uri: String,
}

/// The class file compiled from source `entry` of an archive, without the module folder a JDK 9+
/// `src.zip` starts with. `None` for `package-info.java` and `module-info.java`.
pub(crate) fn source_class_entry(entry: &str) -> Option<String> {
    let stem = entry.strip_suffix(".java")?;
    // Unlike a module, a package folder can't have a dot in its name.
    let class = stem.split_once('/').filter(|(module, _)| module.contains('.')).map_or(stem, |(_, class)| class);
    (!class.ends_with("-info")).then(|| format!("{class}.class"))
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

fn classpath_params(path: &Path, test: bool) -> Value {
    json!({"uri": uri::path_to_uri_string(path), "scope": if test { "test" } else { "runtime" }})
}

/// Errors that say the same as a `null` answer: the server has no module for the path.
/// java-analyzer fails the request instead of answering `null` for a module whose folder it
/// recorded through a `<module>../…</module>` entry, which it matches unnormalized (#16037).
fn no_module_for_path(message: &str) -> bool {
    message.to_ascii_lowercase().contains("does not belong to any module")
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

/// The editor path for a materialized `java-analyzer/classFile` document. IPC paths are
/// `/`-separated on every OS, matching session restore and the UI's path comparisons.
fn resolved_class_file_path(uri: &str) -> IdeResult<String> {
    uri::uri_to_path(uri)
        .map(|path| to_ipc(&path))
        .ok_or_else(|| IdeError::new(ErrorKind::Protocol, format!("{CLASS_FILE}: expected a file URI")))
}

/// Whether the server reports import via JDT LS status events. java-analyzer, which a
/// user may configure under jdtls' name, uses a progress token instead.
pub(crate) fn reports_import(server: &Server) -> bool {
    server.name == JDTLS && !is_java_analyzer(&binary(server))
}

pub(crate) fn is_java_analyzer_server(server: &Server) -> bool {
    server.name == "java-analyzer" || is_java_analyzer(&binary(server))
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
    fn class_file_uri_roundtrips_to_an_ipc_path() {
        let path = std::env::temp_dir().join("java-analyzer").join("module-info.java");
        let uri = crate::uri::path_to_uri_string(&path);
        assert_eq!(resolved_class_file_path(&uri).unwrap(), to_ipc(&path));
        assert!(resolved_class_file_path("jdt://contents/x/module-info.class").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn class_file_uri_uses_forward_slashes_on_windows() {
        assert_eq!(
            resolved_class_file_path(
                "file:///C:/Users/u/AppData/Local/java-analyzer/sources/stubs/abc/module-info.java"
            )
            .unwrap(),
            "C:/Users/u/AppData/Local/java-analyzer/sources/stubs/abc/module-info.java"
        );
    }

    #[test]
    fn library_budget_accounts_for_every_module() {
        let libraries = json!([{ "path": "a".repeat(1024), "test": false }]);
        assert!(library_snapshot_fits(1_000, &libraries));
        assert!(!library_snapshot_fits(20_000, &libraries));
    }

    #[test]
    fn missing_java_analyzer_leaves_jdtls_to_serve_the_module() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        let manager =
            LspManager::new(root.to_path_buf(), Arc::new(LanguageRegistry::load(None).unwrap()), Arc::new(|_| {}));
        assert!(!manager.java_served_by_jdtls(root));
        assert_eq!(manager.java_analyzer_binary(root).as_deref(), Some(Path::new("java-analyzer")));

        let analyzer = manager
            .servers_for(&LanguageId::new("java"), root)
            .into_iter()
            .find(|s| s.name == "java-analyzer")
            .unwrap();
        let generation = analyzer.begin_start().unwrap();
        assert!(analyzer.fail_start(generation, Conn::Missing, manager.sink(), ServerStatus::Missing, None));

        assert!(manager.java_served_by_jdtls(root));
    }

    #[tokio::test]
    async fn first_debug_uses_jdtls_when_the_configured_analyzer_is_missing() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        let manager =
            LspManager::new(root.to_path_buf(), Arc::new(LanguageRegistry::load(None).unwrap()), Arc::new(|_| {}));
        let missing = root.join("missing/java-analyzer");
        manager.set_config_hook(Box::new(move |cfg, _| {
            if cfg.name == "java-analyzer" {
                cfg.command = missing.to_string_lossy().into_owned();
            }
        }));

        assert!(!manager.java_served_by_jdtls(root));
        assert!(!manager.java_debug_uses_analyzer(root).await.unwrap());
        assert!(manager.java_served_by_jdtls(root));
    }

    #[tokio::test]
    async fn first_debug_keeps_an_installed_analyzer_without_starting_it() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        let manager =
            LspManager::new(root.to_path_buf(), Arc::new(LanguageRegistry::load(None).unwrap()), Arc::new(|_| {}));
        let command = root.join(if cfg!(windows) { "java-analyzer.exe" } else { "java-analyzer" });
        std::fs::write(&command, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&command, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        manager.set_config_hook(Box::new(move |cfg, _| {
            if cfg.name == "java-analyzer" {
                cfg.command = command.to_string_lossy().into_owned();
            }
        }));

        assert!(manager.java_debug_uses_analyzer(root).await.unwrap());
        assert_eq!(manager.java_analyzer(root).unwrap().status(), ServerStatus::Stopped);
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
