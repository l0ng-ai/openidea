//! jdtls extensions used to run and debug Java: workspace build, runtime
//! classpaths and the project's JDK (`java.project.*`), and the java-debug
//! bundle's debug server (`vscode.java.startDebugSession`).
//!
//! jdtls is started on demand for the module, so a run configuration works
//! without a Java editor open.

use crate::server::{Running, Server};
use crate::{LspManager, Target};
use ide_core::error::{ErrorData, ErrorKind};
use ide_core::event::LspRefreshKind;
use ide_core::{CancellationToken, IdeError, IdeResult, LanguageId, Location, Pos};
use lsp_types as lsp;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub(crate) const SERVER: &str = "jdtls";
/// How the JVM exits with `-XX:+ExitOnOutOfMemoryError`, one of our defaults for jdtls.
pub(crate) const OUT_OF_MEMORY_EXIT: i32 = 3;
/// Shown once per session; the UI adds a button that opens the Java settings.
pub(crate) const OUT_OF_MEMORY: &str = "The Java language server stopped because it reached its memory limit and is restarted, so code intelligence may pause. If this happens again, raise the limit in its JVM options, for example -Xmx4g.";
pub(crate) const STATIC_METHODS: &str = "openidea.java.staticMethods";

// Avoid an extra server round trip for ordinary expressions and qualified names.
pub(crate) fn type_receiver(before: &str) -> bool {
    let identifier = |c: char| c.is_alphanumeric() || matches!(c, '_' | '$');
    let Some(left) = before.trim_end_matches(identifier).strip_suffix('.') else { return false };
    let prefix = left.trim_end_matches(identifier);
    !prefix.trim_end().ends_with('.') && left[prefix.len()..].starts_with(char::is_uppercase)
}

const GENERATED_SOURCES: &str = "openidea.java.generatedSources";
const COMPILER_OUTPUTS: &str = "openidea.java.compilerOutputs";
const METHOD_REFERENCE_DEFINITION: &str = "openidea.java.methodReferenceDefinition";

pub(crate) mod configuration;
pub(crate) mod exception_breakpoints;
mod exception_type;
mod extract_interface;
mod formatter;
mod generated;
pub(crate) use generated::is_processor_output;
mod hierarchy;
pub(crate) mod jvm_inspect;
mod move_refactoring;
pub(crate) mod redefine;
pub(crate) mod reserved_names;
mod signature;
pub(crate) mod stream_trace;
pub use formatter::{configure_formatter, configure_java_analyzer_profile};
pub(crate) use formatter::{format_request_options, keep_first_column_comments};
/// First start imports the Maven / Gradle model, which can take minutes.
const READY_TIMEOUT: Duration = Duration::from_secs(240);

/// When a jdtls asked for now must be ready.
pub(crate) fn ready_by() -> tokio::time::Instant {
    tokio::time::Instant::now() + READY_TIMEOUT
}
/// A workspace build of a large multi-module project can take far longer than
/// an editor request; the user can always cancel the launch waiting on it.
const BUILD_TIMEOUT: Duration = Duration::from_secs(20 * 60);
pub(crate) const COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
/// How long to retry while the project is still being imported. The first import of a large
/// multi-module Maven project takes minutes, and m2e only registers the aggregator project at
/// the very end, so this must cover it rather than a few seconds.
const IMPORT_WAIT: Duration = Duration::from_secs(240);
/// Compile errors listed with a launch; the rest are only counted.
const MAX_LAUNCH_ERRORS: usize = 10;
/// Closed Java files rechecked after a project update. Errors are preferred.
/// Build markers can be published just after `java/buildWorkspace` answers.
const ERRORS_WAIT: Duration = Duration::from_secs(2);

const ACCESS_OPTIONS: [&str; 2] = [
    "org.eclipse.jdt.core.compiler.problem.forbiddenReference",
    "org.eclipse.jdt.core.compiler.problem.discouragedReference",
];

const LEVEL_OPTIONS: [&str; 3] = [
    "org.eclipse.jdt.core.compiler.source",
    "org.eclipse.jdt.core.compiler.compliance",
    "org.eclipse.jdt.core.compiler.codegen.targetPlatform",
];

/// Keep the source model in protocol settings so jdtls's invisible-project
/// initialization and configuration use the same roots as workspace builds.
pub fn configure_source_paths(cfg: &mut ide_language::LanguageServerConfig, paths: Option<Vec<String>>) {
    if cfg.name != SERVER {
        return;
    }
    if let Some(paths) = paths {
        let mut settings = cfg.settings.take().unwrap_or_else(|| json!({}));
        settings["java"]["project"]["sourcePaths"] = json!(paths);
        cfg.settings = Some(settings);
    }
}

/// Applies Project Structure compiler output path, project libraries (and source attachments),
/// and Web facet `WEB-INF/lib` directories to jdtls `java.project.*` settings.
pub fn configure_project_structure(
    cfg: &mut ide_language::LanguageServerConfig,
    root: &Path,
    server_root: &Path,
    structure: &ide_core::settings::ProjectStructureSettings,
) {
    if cfg.name != SERVER {
        return;
    }
    let module_cfg = structure.module_settings(root, server_root);
    let module_output = module_cfg.map(|m| m.compiler_output.trim()).filter(|s| !s.is_empty());
    let output_path = if let Some(output) = module_output {
        // The dialog stores paths relative to the project, JDT expects the server root.
        let path = root.join(output);
        match path.strip_prefix(server_root) {
            Ok(relative) => Some(relative.to_string_lossy().replace('\\', "/")),
            Err(_) => {
                cfg.launch_error = Some(format!("Java compiler output must be inside its module: {}", path.display()));
                None
            }
        }
    } else {
        let output = structure.compiler_output.trim();
        if output.is_empty() {
            None
        } else if Path::new(output).is_absolute() {
            match Path::new(output).strip_prefix(server_root) {
                Ok(relative) => Some(relative.to_string_lossy().replace('\\', "/")),
                Err(_) => {
                    cfg.launch_error = Some(format!("Java compiler output must be inside its module: {output}"));
                    None
                }
            }
        } else {
            Some(output.replace('\\', "/"))
        }
    };

    let normalize = |entry: &str| -> Option<String> {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            return None;
        }
        // JDT resolves relative library globs against its own root, which may be a submodule.
        Some(root.join(trimmed).to_string_lossy().replace('\\', "/"))
    };
    let normalize_class = |entry: &str| -> Option<String> {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            return None;
        }
        let resolved = root.join(trimmed);
        let path = resolved.to_string_lossy().replace('\\', "/");
        // A directory library root (e.g. `WebRoot/WEB-INF/lib`) needs a `**/*.jar` glob so jdtls
        // indexes the JAR archives inside it rather than ignoring the bare folder path.
        if resolved.is_dir() && !ide_core::settings::jar_files(&resolved, true).is_empty() {
            return Some(format!("{}/**/*.jar", path.trim_end_matches('/')));
        }
        Some(path)
    };
    let mut include: Vec<String> = Vec::new();
    let mut sources = serde_json::Map::new();
    for lib in &structure.libraries {
        let class_entries: Vec<String> = lib.classes.iter().filter_map(|c| normalize_class(c)).collect();
        let source_entries: Vec<String> = lib.sources.iter().filter_map(|s| normalize(s)).collect();
        for c in &class_entries {
            if !include.contains(c) {
                include.push(c.clone());
            }
        }
        for (class, source) in class_entries.iter().zip(&source_entries) {
            if !class.contains('*') {
                sources.insert(class.clone(), json!(source));
            }
        }
    }
    for facet in &structure.facets {
        if facet.kind == "web" && root.join(&facet.module) == server_root {
            let web_root = facet.web_root.trim();
            let web_root = if web_root.is_empty() { "src/main/webapp" } else { web_root };
            if let Some(path) = normalize(web_root) {
                let glob = format!("{}/WEB-INF/lib/**/*.jar", path.trim_end_matches('/'));
                if !include.contains(&glob) {
                    include.push(glob);
                }
            }
        }
    }

    if output_path.is_none() && include.is_empty() {
        return;
    }
    let mut settings = cfg.settings.take().unwrap_or_else(|| json!({}));
    if let Some(output) = output_path {
        settings["java"]["project"]["outputPath"] = json!(output);
    }
    if !include.is_empty() {
        let existing = &settings["java"]["project"]["referencedLibraries"];
        let mut libraries = if existing.is_object() {
            existing.clone()
        } else if existing.is_array() {
            json!({ "include": existing })
        } else {
            json!({ "include": ["lib/**/*.jar"] })
        };
        let mut entries = libraries["include"].as_array().cloned().unwrap_or_default();
        for path in include {
            let path = json!(path);
            if !entries.contains(&path) {
                entries.push(path);
            }
        }
        libraries["include"] = json!(entries);
        if !sources.is_empty() {
            let mut attachments = libraries["sources"].as_object().cloned().unwrap_or_default();
            attachments.extend(sources);
            libraries["sources"] = json!(attachments);
        }
        settings["java"]["project"]["referencedLibraries"] = libraries;
    }
    cfg.settings = Some(settings);
}

pub(crate) fn source_paths_removed(
    current: &ide_language::LanguageServerConfig,
    next: &ide_language::LanguageServerConfig,
) -> bool {
    current.name == SERVER
        && crate::handler::all_settings(current).pointer("/java/project/sourcePaths").is_some()
        && crate::handler::all_settings(next).pointer("/java/project/sourcePaths").is_none()
}

pub(crate) fn maven_settings_changed(
    current: &ide_language::LanguageServerConfig,
    next: &ide_language::LanguageServerConfig,
) -> bool {
    if current.name != SERVER {
        return false;
    }
    let before = crate::handler::all_settings(current);
    let after = crate::handler::all_settings(next);
    ["/java/maven/updateSnapshots", "/java/maven/downloadSources", "/java/configuration/maven/userSettings"]
        .iter()
        .any(|path| before.pointer(path) != after.pointer(path))
}

pub(crate) fn source_trigger(root: &Path, paths: &[Value]) -> Option<PathBuf> {
    for path in paths.iter().filter_map(Value::as_str) {
        // Runs can start jdtls without an editor. Invisible-project import still
        // needs a Java trigger file; discovery is bounded and runs off async workers.
        let found = ignore::WalkBuilder::new(root.join(path))
            .standard_filters(false)
            .max_depth(Some(32))
            .build()
            .take(4000)
            .filter_map(Result::ok)
            .find(|e| {
                e.file_type().is_some_and(|t| t.is_file()) && e.path().extension().is_some_and(|ext| ext == "java")
            });
        if let Some(entry) = found {
            return Some(entry.into_path());
        }
    }
    None
}

fn compiler_defaults(cfg: &ide_language::LanguageServerConfig) -> Value {
    // updateSettings persists project options. Only use it when jdtls redirects
    // generated metadata into its workspace, and never touch an existing .settings.
    let metadata = cfg.args.iter().rev().find_map(|a| {
        a.strip_prefix("--jvm-arg=").unwrap_or(a).strip_prefix("-Djava.import.generatesMetadataFilesAtProjectRoot=")
    });
    if metadata != Some("false") {
        return json!({});
    }
    let settings = crate::handler::all_settings(cfg);
    let Some(url) = settings
        .pointer("/java/settings/url")
        .or_else(|| settings.pointer("/settings/java/settings/url"))
        .and_then(Value::as_str)
    else {
        return json!({});
    };
    let path = crate::uri::uri_to_path(url).unwrap_or_else(|| PathBuf::from(url));
    let Ok(prefs) = std::fs::read_to_string(path) else { return json!({}) };
    let mut options = serde_json::Map::new();
    for line in prefs.lines() {
        if let Some((key, value)) = line.split_once('=') {
            let (k, v) = (key.trim(), value.trim());
            if (ACCESS_OPTIONS.contains(&k) && ["error", "warning", "info", "ignore"].contains(&v))
                || (LEVEL_OPTIONS.contains(&k) && ["1.8", "11", "17", "21", "25"].contains(&v))
            {
                options.insert(k.into(), json!(v));
            }
        }
    }
    Value::Object(options)
}

fn cache_owned_maven_settings(root: &Path) -> bool {
    root.join("pom.xml").is_file() && matches!(root.join(".settings").try_exists(), Ok(false))
}

/// Result of `java/buildWorkspace` (jdtls `BuildWorkspaceStatus`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum JavaBuildStatus {
    Failed,
    Succeeded,
    /// Compiled, but some project has compile errors.
    WithErrors,
    Cancelled,
}

impl JavaBuildStatus {
    pub fn from_code(code: i64) -> Self {
        match code {
            1 => Self::Succeeded,
            2 => Self::WithErrors,
            3 => Self::Cancelled,
            _ => Self::Failed,
        }
    }
}

/// What it takes to start a JVM for a module: classpath entries in order and
/// the JDK jdtls compiles the project against.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JavaClasspath {
    pub project_root: Option<ide_core::IpcPath>,
    pub class_paths: Vec<String>,
    pub module_paths: Vec<String>,
}

/// Everything needed to launch a class of a module: build outcome, classpath and JDK.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JavaLaunchInfo {
    /// `None` when no build was requested.
    pub build: Option<JavaBuildStatus>,
    pub project_root: Option<ide_core::IpcPath>,
    pub class_paths: Vec<String>,
    pub module_paths: Vec<String>,
    /// Class directories the IDE's Java build or the build tool wrote for this launch (empty when
    /// jdtls compiled it, or nothing was built and none were recorded). HotSwap reloads the changed
    /// `.class` files under them.
    pub output_dirs: Vec<String>,
    /// Class files javac wrote in this build (empty when jdtls or a build tool compiled):
    /// java-analyzer's `redefineClasses` reloads exactly these instead of scanning for changes.
    pub written_classes: Vec<String>,
    /// Path list separator of the host that runs the JVM.
    pub path_list_separator: String,
    /// JDK home jdtls compiles the project against.
    pub java_home: Option<ide_core::IpcPath>,
    /// The `java` launcher to use (filled in by the caller from the installed JDKs).
    pub java_exec: Option<String>,
    /// How a launcher that builds the command line itself must shorten it (java-debug's
    /// `shortenCommandLine`: `none` | `jarmanifest` | `argfile`; filled in by the caller).
    pub shorten_command_line: Option<String>,
    /// First compile errors of the workspace when the build had errors.
    pub errors: Vec<JavaCompileError>,
    /// All compile errors (`errors` is capped).
    pub error_count: u32,
    /// Likely causes of the errors worth telling the user (e.g. a missing Lombok agent).
    pub hints: Vec<String>,
}

/// One error diagnostic; `line` / `column` are 1-based for display.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JavaCompileError {
    pub path: ide_core::IpcPath,
    pub line: u32,
    pub column: u32,
    pub message: String,
}

/// Holds off JDT writers while an external compiler builds and snapshots launch outputs.
/// Restores current settings even when preparation fails or is cancelled.
pub struct JavaExternalBuild {
    server: Arc<Server>,
    run: Running,
    _lock: tokio::sync::OwnedMutexGuard<()>,
    _permit: crate::java_build_coordinator::BuildPermit,
}

impl Drop for JavaExternalBuild {
    fn drop(&mut self) {
        self.server.java_autobuild_suspended.store(false, std::sync::atomic::Ordering::SeqCst);
        let settings = crate::handler::all_settings(&self.server.effective_config());
        if let Err(e) = self.run.peer.notify("workspace/didChangeConfiguration", json!({ "settings": settings })) {
            tracing::debug!("jdtls: restoring autobuild: {e}");
        }
    }
}

/// The Gradle tooling API's own messages for a build that failed, ahead of its cause.
const GRADLE_TOOLING_FAILURES: [&str; 4] = [
    "The supplied phased action failed with an exception",
    "Could not run phased build action",
    "Could not run build action",
    "Could not fetch model of type",
];

/// A diagnostic's message on one line. Buildship marks a Gradle project whose sync failed with
/// the tooling API's message on the first line and the build's own error last ("… failed with
/// an exception.\nA problem occurred evaluating root project 'app'.\n<the error>"); that error is
/// kept as the cause.
fn launch_message(message: &str) -> String {
    let mut lines = message.lines().map(str::trim).filter(|l| !l.is_empty());
    let first = lines.next().unwrap_or_default();
    match lines.next_back() {
        Some(cause) if GRADLE_TOOLING_FAILURES.iter().any(|m| first.contains(m)) => format!("{first} Cause: {cause}"),
        _ => first.to_owned(),
    }
}

/// Error diagnostics sorted by file and position, capped at `limit`, and their total.
pub fn compile_errors(
    diagnostics: Vec<(PathBuf, lsp_types::Diagnostic)>,
    limit: usize,
) -> (Vec<JavaCompileError>, u32) {
    let mut errors: Vec<JavaCompileError> = diagnostics
        .into_iter()
        .filter(|(_, d)| d.severity == Some(lsp_types::DiagnosticSeverity::ERROR))
        .map(|(path, d)| JavaCompileError {
            path: path.into(),
            line: d.range.start.line + 1,
            column: d.range.start.character + 1,
            message: launch_message(&d.message),
        })
        .collect();
    errors.sort_by(|a, b| (&a.path, a.line, a.column).cmp(&(&b.path, b.line, b.column)));
    let count = u32::try_from(errors.len()).unwrap_or(u32::MAX);
    errors.truncate(limit);
    (errors, count)
}

fn launch_path(path: &Path) -> PathBuf {
    // Resolve existing ancestors too: diagnostics may name a file that was just deleted.
    let resolved = path.ancestors().find_map(|ancestor| {
        ide_core::canonicalize(ancestor).ok().map(|root| root.join(path.strip_prefix(ancestor).unwrap()))
    });
    let mut path = resolved.as_deref().unwrap_or(path).to_string_lossy().replace('\\', "/");
    if path.as_bytes().get(1) == Some(&b':') {
        path[..1].make_ascii_lowercase();
    }
    PathBuf::from(path)
}

/// The runtime classpath identifies the launched module's dependencies: a directory
/// filter alone either drops their errors or includes unrelated reactor modules.
struct LaunchScope {
    module: PathBuf,
    /// None means the dependency scope could not be resolved; retain all errors.
    roots: Option<Vec<PathBuf>>,
    test: bool,
}

impl LaunchScope {
    fn new(module: &Path, test: bool, cp: Option<&JavaClasspath>) -> Self {
        let started = Instant::now();
        let module = launch_path(module);
        let roots = cp.and_then(|cp| {
            let mut roots = vec![module.clone()];
            let mut has_output = false;
            let mut projects = std::collections::HashMap::<PathBuf, Option<PathBuf>>::new();
            for entry in cp.class_paths.iter().chain(&cp.module_paths) {
                let path = crate::uri::uri_to_path(entry).unwrap_or_else(|| PathBuf::from(entry));
                if path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("jar") || ext.eq_ignore_ascii_case("zip"))
                {
                    continue;
                }
                let path = launch_path(&path);
                let root = path
                    .ancestors()
                    .find_map(|ancestor| {
                        let relative = path.strip_prefix(ancestor).ok()?;
                        let output = match ancestor.file_name()?.to_str()? {
                            "target" => relative == Path::new("classes") || relative == Path::new("test-classes"),
                            "build" => relative.starts_with("classes") || relative.starts_with("resources"),
                            _ => false,
                        };
                        output.then(|| ancestor.parent().map(Path::to_path_buf)).flatten()
                    })
                    .or_else(|| {
                        let mut visited = Vec::new();
                        let mut project = None;
                        for ancestor in path.ancestors() {
                            if let Some(cached) = projects.get(ancestor) {
                                project = cached.clone();
                                break;
                            }
                            visited.push(ancestor.to_path_buf());
                            if ["pom.xml", "build.gradle", "build.gradle.kts", ".project"]
                                .iter()
                                .any(|name| ancestor.join(name).is_file())
                            {
                                project = Some(ancestor.to_path_buf());
                                break;
                            }
                        }
                        for ancestor in visited {
                            projects.insert(ancestor, project.clone());
                        }
                        project
                    })?;
                has_output = true;
                if !roots.contains(&root) {
                    roots.push(root);
                }
            }
            has_output.then_some(roots)
        });
        tracing::debug!(
            elapsed_us = started.elapsed().as_micros(),
            scoped = roots.is_some(),
            "Java launch diagnostic scope"
        );
        Self { module, roots, test }
    }

    fn includes(&self, path: &Path) -> bool {
        let Some(roots) = &self.roots else { return true };
        let path = launch_path(path);
        let Some(root) =
            roots.iter().filter(|root| path.starts_with(root)).max_by_key(|root| root.components().count())
        else {
            return false;
        };
        let relative = path.strip_prefix(root).unwrap();
        let parts: Vec<_> = relative.components().collect();
        let test_source = parts.windows(2).any(|pair| pair[0].as_os_str() == "src" && pair[1].as_os_str() == "test");
        !test_source || (self.test && *root == self.module)
    }
}

/// m2e can run package-phase mojos such as `dependency:copy-dependencies` during
/// `java/buildWorkspace`. In an incremental IDE build the reactor jars are not
/// packaged, so the plugin fails with MDEP-187 (copy) or MDEP-98 (unpack). That is
/// not a Java compile error, and a main-class launch does not need the copied jars.
/// The IDE's Java build never runs the mojo; ignoring the marker gives a launch jdtls
/// compiles the same result when the Java sources compiled.
fn is_reactor_packaging_mojo_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("has not been packaged yet") && lower.contains("executed after packaging")
}

/// JDTLS reports all imported projects; report errors for the launch and its dependencies.
fn launch_compile_errors(
    scope: &LaunchScope,
    diagnostics: Vec<(PathBuf, lsp_types::Diagnostic)>,
) -> (Vec<JavaCompileError>, u32) {
    compile_errors(
        diagnostics
            .into_iter()
            .filter(|(path, d)| scope.includes(path) && !is_reactor_packaging_mojo_error(&d.message))
            .collect(),
        MAX_LAUNCH_ERRORS,
    )
}

pub(crate) fn classpath_arguments(path: &Path, test: bool) -> Vec<Value> {
    let options = json!({ "scope": if test { "test" } else { "runtime" } });
    vec![json!(crate::uri::path_to_uri_string(path)), json!(options.to_string())]
}

/// `java.project.getClasspaths` result.
pub fn parse_classpaths(v: &Value) -> JavaClasspath {
    let strings = |key: &str| -> Vec<String> {
        v.get(key)
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default()
    };
    JavaClasspath {
        project_root: v
            .get("projectRoot")
            .and_then(Value::as_str)
            .map(|r| crate::uri::uri_to_path(r).unwrap_or_else(|| PathBuf::from(r)).into()),
        class_paths: strings("classpaths"),
        module_paths: strings("modulepaths"),
    }
}

/// Folders of `cp` inside the project that don't exist: build outputs deleted outside
/// the IDE. Archives and folders outside the project (dependencies) are left out.
fn missing_outputs(cp: &JavaClasspath, project_root: &Path) -> Vec<PathBuf> {
    cp.class_paths
        .iter()
        .chain(&cp.module_paths)
        .map(PathBuf::from)
        .filter(|p| p.starts_with(project_root) && p.extension().is_none() && !p.exists())
        .collect()
}

/// Puts each folder jdtls compiled into before the Maven output folder it stands for in `paths`,
/// which keeps the resources.
fn insert_compiler_outputs(paths: &mut Vec<String>, outputs: &HashMap<String, String>) {
    *paths = std::mem::take(paths).into_iter().flat_map(|p| [outputs.get(&p).cloned(), Some(p)]).flatten().collect();
}

/// `vscode.java.startDebugSession` answers the port as a number (or numeric string); asked for
/// protocol version 2, java-debug 0.60.1+ answers `{port, authToken}` instead, and a connection
/// must present that token before its first message ([`java_debug_auth_preamble`]).
pub fn parse_debug_server(v: &Value) -> Option<(u16, Option<String>)> {
    let port = |v: &Value| {
        v.as_u64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())).and_then(|p| u16::try_from(p).ok())
    };
    let Some(server) = v.as_object() else { return port(v).map(|p| (p, None)) };
    let token = server.get("authToken").and_then(Value::as_str);
    // java-debug's tokens are short and alphanumeric; anything else would break the framing.
    let valid = |t: &&str| (1..=64).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    Some((port(server.get("port")?)?, Some(token.filter(valid)?.to_owned())))
}

/// What a connection to java-debug's DAP server sends first when the server handed out `token`.
pub fn java_debug_auth_preamble(token: &str) -> String {
    format!("JavaDebug-Auth: {token}\r\n\r\n")
}

/// `vscode.java.resolveMainClass` → the Java project `main_class` belongs to, or, without a match,
/// the one project every main class it found belongs to.
pub fn parse_main_class_project(v: &Value, main_class: Option<&str>) -> Option<String> {
    let items = v.as_array()?;
    fn project(item: &Value) -> Option<&str> {
        item.get("projectName").and_then(Value::as_str).filter(|s| !s.is_empty())
    }
    if let Some(main_class) = main_class
        && let Some(name) = items
            .iter()
            .find(|item| item.get("mainClass").and_then(Value::as_str) == Some(main_class))
            .and_then(project)
    {
        return Some(name.to_owned());
    }
    let mut names = items.iter().filter_map(project);
    let first = names.next()?;
    names.all(|name| name == first).then(|| first.to_owned())
}

/// `java.project.getSettings` → the project's VM install location, if any.
pub fn parse_vm_location(v: &Value) -> Option<PathBuf> {
    v.get("org.eclipse.jdt.ls.core.vm.location").and_then(Value::as_str).filter(|s| !s.is_empty()).map(PathBuf::from)
}

/// Errors that mean "jdtls has not imported this project (yet)".
fn not_imported(e: &IdeError) -> bool {
    let m = e.message.to_ascii_lowercase();
    m.contains("does not belong to any java project")
        || m.contains("not a java project")
        || m.contains("no project")
        || m.contains("cannot find")
        // `java.project.getClasspaths` fails this way while m2e is still importing: the temporary
        // launch configuration names a Maven project the Eclipse workspace has not registered yet.
        || m.contains("references non-existing project")
}

const BUILD_FILES: [&str; 5] =
    ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"];

/// Errors on the build files of `module` and the builds enclosing it, nearest first, as
/// `path: message` (relative to `root`). When m2e or Buildship can't configure a module (a build
/// plugin or parent that doesn't resolve), it stays out of the Java model and these say why.
fn build_file_errors(diagnostics: &[(PathBuf, lsp_types::Diagnostic)], root: &Path, module: &Path) -> Vec<String> {
    let mut errors: Vec<_> = diagnostics
        .iter()
        .filter(|(path, d)| {
            d.severity == Some(lsp_types::DiagnosticSeverity::ERROR)
                && path.file_name().and_then(|n| n.to_str()).is_some_and(|n| BUILD_FILES.contains(&n))
                && path.parent().is_some_and(|dir| module.starts_with(dir))
        })
        .map(|(path, d)| {
            let message = launch_message(&d.message);
            let message = message.trim().trim_end_matches(':');
            (path.components().count(), format!("{}: {message}", path.strip_prefix(root).unwrap_or(path).display()))
        })
        .collect();
    errors.sort_by_key(|(depth, _)| std::cmp::Reverse(*depth));
    let mut seen = HashSet::new();
    errors.into_iter().map(|(_, e)| e).filter(|e| seen.insert(e.clone())).collect()
}

/// The java-debug bundle is not loaded into jdtls.
fn missing_bundle(e: &IdeError) -> bool {
    let m = e.message.to_ascii_lowercase();
    m.contains("no delegatecommandhandler") || m.contains("unsupported command") || m.contains("not supported")
}

/// Cancel local waits without interrupting a shared server's startup or import.
pub(crate) async fn cancellable_wait<T>(
    cancel: &CancellationToken,
    wait: impl std::future::Future<Output = T>,
) -> IdeResult<T> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(IdeError::cancelled()),
        result = wait => Ok(result),
    }
}

impl LspManager {
    /// m2e generates a project-specific forbidden-reference error, overriding
    /// workspace defaults. Apply those defaults only to cache-owned metadata.
    async fn java_configure_compiler(&self, server: &Server, run: &Running) -> IdeResult<bool> {
        let options = compiler_defaults(&server.effective_config());
        if options.as_object().is_none_or(|o| o.is_empty()) {
            return Ok(false);
        }
        let command = |name: &str, arguments: Value| {
            let params = json!({"command": name, "arguments": arguments});
            let peer = run.peer.clone();
            async move {
                tokio::time::timeout(
                    COMMAND_TIMEOUT,
                    peer.request::<_, Value>("workspace/executeCommand", params, None),
                )
                .await
                .unwrap_or(Err(ide_jsonrpc::RpcError::Timeout))
                .map_err(|e| crate::rpc_err(SERVER, "workspace/executeCommand", e))
            }
        };
        let projects = command("java.project.getAll", json!([])).await?;
        let mut changed = false;
        for uri in projects.as_array().into_iter().flatten().filter_map(Value::as_str) {
            let Some(root) = crate::uri::uri_to_path(uri) else { continue };
            // An existing .settings is owned by the project, even if it currently
            // contains preferences for another Eclipse plugin.
            if !cache_owned_maven_settings(&root) {
                continue;
            }
            let keys: Vec<_> = options.as_object().unwrap().keys().collect();
            let current = command("java.project.getSettings", json!([uri, keys])).await?;
            if options.as_object().unwrap().iter().all(|(k, v)| current.get(k) == Some(v)) {
                continue;
            }
            command("java.project.updateSettings", json!([uri, options])).await?;
            changed = true;
        }
        Ok(changed)
    }

    /// Start Java in trusted build-root projects during idle startup, so configuration
    /// navigation can warm after import even when no Java editor has been opened.
    pub fn prewarm_java_configuration(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        self.runtime.spawn(async move {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let Some(mgr) = weak.upgrade() else { return };
            if mgr.shutting_down.load(std::sync::atomic::Ordering::Acquire)
                || !mgr.execution_allowed.load(std::sync::atomic::Ordering::Acquire)
            {
                return;
            }
            let root = mgr.project_root.clone();
            let java_project = tokio::task::spawn_blocking(move || {
                ["pom.xml", "build.gradle", "build.gradle.kts", ".classpath"]
                    .iter()
                    .any(|name| root.join(name).is_file())
            })
            .await
            .unwrap_or(false);
            if java_project {
                for server in mgr.servers_for(&LanguageId::new("java"), &mgr.project_root) {
                    if server.name == SERVER {
                        mgr.ensure_started(&server);
                    }
                }
            }
        });
    }

    pub(crate) fn java_import_ready(self: &Arc<Self>, server: Arc<Server>, generation: u64) {
        // Files opened before this import never rebind to the imported project on the
        // server side; reopen them so their changes and diagnostics flow again.
        self.rebind_java_documents(&server, generation);
        let mgr = self.clone();
        self.runtime.spawn(async move {
            let Some(run) = server.running_gen(generation) else { return };
            mgr.sync_generated_sources(&server, &run).await;
            let compiler_changed = match mgr.java_configure_compiler(&server, &run).await {
                Ok(changed) => changed,
                Err(e) => {
                    tracing::warn!("jdtls: cannot apply compiler defaults: {e}");
                    false
                }
            };
            // Closed files that received diagnostics before import/compiler/generated-sources
            // settled would otherwise keep stale errors until opened.
            if compiler_changed || mgr.has_closed_java_diagnostics(&server) {
                mgr.refresh_java_diagnostics(&server, &run, generation, true).await;
            }
            // The extension only queues bounded, low-priority work; this request
            // never waits for the configuration index itself to be built.
            const WARMUP: &str = "openidea.java.configuration.warmup";
            if server.running_gen(generation).is_some()
                && run.caps.read().commands().iter().any(|command| command == WARMUP)
            {
                let preferred: Vec<_> = mgr
                    .docs
                    .lock()
                    .values()
                    .filter(|doc| matches!(doc.language.as_str(), "yaml" | "properties"))
                    .map(|doc| doc.uri.to_string())
                    .collect();
                let result = tokio::time::timeout(
                    Duration::from_secs(5),
                    run.peer.request::<_, Value>(
                        "workspace/executeCommand",
                        json!({"command": WARMUP, "arguments": ["start", preferred]}),
                        None,
                    ),
                )
                .await;
                if !matches!(result, Ok(Ok(_))) {
                    tracing::debug!("jdtls: configuration warmup unavailable; retaining on-demand navigation");
                }
            }
        });
    }

    fn has_closed_java_diagnostics(&self, server: &Server) -> bool {
        let open: HashSet<PathBuf> = self.docs.lock().values().map(|d| d.path.clone()).collect();
        server
            .diagnostics_snapshot()
            .into_iter()
            .any(|(path, _)| path.extension().is_some_and(|e| e == "java") && !open.contains(&path))
    }
}

fn closed_java_refresh_uris(server: &Server, seen: &HashSet<String>) -> Vec<String> {
    let mut files: Vec<(bool, PathBuf)> = Vec::new();
    for (path, items) in server.diagnostics_by_path() {
        if !path.is_absolute() || !path.extension().is_some_and(|e| e == "java") {
            continue;
        }
        let uri = crate::uri::path_to_uri_string(&path);
        if seen.contains(&uri) {
            continue;
        }
        let has_error = items.iter().any(|d| {
            !matches!(
                d.severity,
                Some(
                    lsp::DiagnosticSeverity::WARNING
                        | lsp::DiagnosticSeverity::INFORMATION
                        | lsp::DiagnosticSeverity::HINT
                )
            )
        });
        files.push((has_error, path));
    }
    // Files with errors first: a newer refresh replaces this one, so the tail may not be reached.
    files.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    files.into_iter().map(|(_, path)| crate::uri::path_to_uri_string(&path)).collect()
}

impl LspManager {
    async fn refresh_java_diagnostics(&self, server: &Server, run: &Running, generation: u64, include_closed: bool) {
        let cancel = server.replace_java_diagnostics_refresh();
        let mut uris: Vec<String> = {
            let docs = self.docs.lock();
            docs.values()
                .filter(|d| {
                    d.language.as_str() == "java"
                        && d.path.is_absolute()
                        && d.servers.iter().any(|a| a.server.id == server.id)
                })
                .map(|d| crate::uri::path_to_uri_string(&d.path))
                .collect()
        };
        if include_closed {
            let mut seen: HashSet<String> = uris.iter().cloned().collect();
            for uri in closed_java_refresh_uris(server, &seen) {
                if seen.insert(uri.clone()) {
                    uris.push(uri);
                }
            }
        }
        for uri in uris {
            if cancel.is_cancelled() || server.running_gen(generation).is_none() {
                return;
            }
            let params = json!({ "command": "java.project.refreshDiagnostics", "arguments": [uri, "thisFile", false] });
            let request = run.peer.request::<_, Value>("workspace/executeCommand", params, None);
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return,
                result = tokio::time::timeout(COMMAND_TIMEOUT, request) => {
                    if let Ok(Err(e)) | Err(e) = result.map_err(|_| ide_jsonrpc::RpcError::Timeout) {
                        tracing::debug!("jdtls: java.project.refreshDiagnostics {uri}: {e}");
                    }
                }
            }
        }
    }

    /// jdtls reports `ProjectStatus` when an import or project update ends (a POM
    /// change, a Maven sync, other Maven profiles), but does not check open documents
    /// again against the new classpath: their errors would stay until the next edit.
    /// Open editors may have cached empty tokens or inheritance results during the import.
    /// Attach generated Maven sources before refreshing either, so both see the new classpath.
    pub(crate) fn java_projects_updated(self: &Arc<Self>, server: Arc<Server>, generation: u64) {
        self.forget_document_symbols(None);
        let mgr = self.clone();
        self.runtime.spawn(async move {
            let Some(run) = server.running_gen(generation) else { return };
            mgr.refresh_java_libraries(&server);
            mgr.sync_generated_sources(&server, &run).await;
            for kind in [LspRefreshKind::SemanticTokens, LspRefreshKind::Inheritance] {
                mgr.sink().emit(ide_core::IdeEvent::LspRefresh { server: server.id, kind });
            }
            mgr.refresh_java_diagnostics(&server, &run, generation, true).await;
        });
    }

    /// Puts Maven plugin output that already exists on disk (`target/generated-sources/...`)
    /// onto the jdtls classpath. Best-effort: only a jdtls that is already running is
    /// touched, so a Maven build does not start the language server by itself.
    pub async fn sync_maven_generated_sources(&self, root: &Path) {
        let servers: Vec<_> = self
            .servers
            .lock()
            .iter()
            .filter(|server| server.name == SERVER && server.running().is_some())
            .filter(|server| server.root == root || root.starts_with(&server.root) || server.root.starts_with(root))
            .cloned()
            .collect();
        for server in servers {
            let Some(run) = server.running() else { continue };
            self.sync_generated_sources(&server, &run).await;
        }
        self.notify_generated_sources(root).await;
    }

    /// Tells the running Java servers that don't import Maven output themselves (java-analyzer)
    /// which generated Java sources below the Maven build folders of `root` appeared, changed or
    /// went since the last call, as watched-file changes. The project's file watcher reports
    /// them as they are written only where it watches the excluded build folder; Linux watches
    /// folder by folder and skips it.
    pub async fn notify_generated_sources(&self, root: &Path) {
        let java = LanguageId::new("java");
        let servers: HashSet<ide_core::ServerId> = self
            .servers
            .lock()
            .iter()
            .filter(|server| server.running().is_some() && !crate::java_project::reports_import(server))
            .filter(|server| server.languages().contains(&java))
            .filter(|server| server.root == root || root.starts_with(&server.root) || server.root.starts_with(root))
            .map(|server| server.id)
            .collect();
        if servers.is_empty() {
            return;
        }
        let scan_root = root.to_path_buf();
        let Ok(Some((files, truncated))) = tokio::task::spawn_blocking(move || generated::java_files(&scan_root)).await
        else {
            return;
        };
        let current: HashMap<PathBuf, std::time::SystemTime> = files.into_iter().collect();
        let (mut created, mut modified, mut removed) = (Vec::new(), Vec::new(), Vec::new());
        {
            let mut reported = self.generated_sources.lock();
            let previous = reported.get(root);
            for (path, stamp) in &current {
                match previous.and_then(|previous| previous.get(path)) {
                    None => created.push(path.clone()),
                    Some(before) if before != stamp => modified.push(path.clone()),
                    Some(_) => {}
                }
            }
            // A listing cut at the limit can't tell a file that went from one it left out.
            if let Some(previous) = previous.filter(|_| !truncated) {
                removed.extend(previous.keys().filter(|path| !current.contains_key(*path)).cloned());
            }
            reported.insert(root.to_path_buf(), current);
        }
        if created.is_empty() && modified.is_empty() && removed.is_empty() {
            return;
        }
        created.sort();
        modified.sort();
        removed.sort();
        self.watched_files_changed_for(Some(&servers), &created, &modified, &removed, &[]);
    }

    async fn sync_generated_sources(&self, server: &Arc<Server>, run: &Running) {
        if !run.caps.read().commands().iter().any(|command| command == GENERATED_SOURCES) {
            return;
        }
        let root = server.root.clone();
        let scan = tokio::task::spawn_blocking(move || generated::scan(&root))
            .await
            .unwrap_or(generated::GeneratedScan { maven: false, roots: Vec::new() });
        if !scan.maven {
            return;
        }
        let arguments: Vec<Value> = scan
            .roots
            .into_iter()
            .map(|root| json!({ "path": root.path.to_string_lossy(), "test": root.test }))
            .collect();
        let params = json!({ "command": GENERATED_SOURCES, "arguments": arguments });
        let request = run.peer.request::<_, Value>("workspace/executeCommand", params, None);
        if let Ok(Err(e)) | Err(e) =
            tokio::time::timeout(COMMAND_TIMEOUT, request).await.map_err(|_| ide_jsonrpc::RpcError::Timeout)
        {
            tracing::debug!("jdtls: {GENERATED_SOURCES}: {e}");
        }
    }

    /// The declaration of a Java method named by `Type::method` / `expr::method` at `pos`.
    /// JDT's selection-based definition can return the functional interface method when the
    /// referenced method is inherited; the extension resolves the AST binding instead.
    pub(crate) async fn java_method_reference_definition(
        &self,
        snap: &crate::DocSnap,
        pos: Pos,
        targets: &[Target],
    ) -> IdeResult<Vec<Location>> {
        let value = if snap.uri.as_str().starts_with("jdt:") {
            let Some(target) = targets.iter().find(|t| t.server.name == SERVER) else { return Ok(Vec::new()) };
            self.call(
                target,
                "workspace/executeCommand",
                json!({ "command": METHOD_REFERENCE_DEFINITION, "arguments": [snap.uri, pos.line, pos.col] }),
                None,
                COMMAND_TIMEOUT,
            )
            .await?
        } else {
            let uri = crate::path_to_uri_string(&snap.path);
            self.jdtls_command(
                &snap.path,
                METHOD_REFERENCE_DEFINITION,
                vec![json!(uri), json!(pos.line), json!(pos.col)],
            )
            .await?
        };
        let locations: Vec<lsp::Location> = serde_json::from_value(value).unwrap_or_default();
        let conv = self.conv(crate::text::Encoding::Utf16);
        Ok(locations.iter().filter_map(|location| conv.location(location)).collect())
    }

    /// The jdtls instance serving `path` (a module directory or source file),
    /// started if needed and waited for.
    async fn jdtls(&self, path: &Path, cancel: &CancellationToken) -> IdeResult<(Arc<Server>, Running)> {
        let java = LanguageId::new("java");
        let pick = || self.servers_for(&java, path).into_iter().find(|s| s.name == SERVER);
        self.ready_jdtls(pick, ready_by(), cancel)
            .await?
            .ok_or_else(|| IdeError::unavailable("no Java language server (jdtls) is configured"))
    }

    /// Starts the jdtls `pick` returns and waits until it is ready by `deadline`, following a
    /// restart or a successor `pick` returns instead. `None` when `pick` returns none.
    async fn ready_jdtls(
        &self,
        pick: impl Fn() -> Option<Arc<Server>>,
        deadline: tokio::time::Instant,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<(Arc<Server>, Running)>> {
        loop {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let Some(server) = pick() else { return Ok(None) };
            self.ensure_started(&server);
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if let Some(run) = cancellable_wait(cancel, server.wait_ready(remaining)).await? {
                return Ok(Some((server, run)));
            }
            let status = server.status();
            if !matches!(
                status,
                ide_core::event::ServerStatus::Missing
                    | ide_core::event::ServerStatus::Misconfigured
                    | ide_core::event::ServerStatus::Crashed
            ) && tokio::time::Instant::now() < deadline
                && let Ok(_restart) =
                    cancellable_wait(cancel, tokio::time::timeout_at(deadline, self.reconfigure_lock.lock())).await?
            {
                // A restart publishes Down while reaping its old JVM. Its successor may
                // also have a new identity after changing the shared workspace.
                if let Some(current) = pick()
                    && current.root.is_dir()
                    && (current.id != server.id || current.is_starting() || current.running().is_some())
                {
                    continue;
                }
            }
            let status = server.status();
            return Err(IdeError::unavailable(match status {
                ide_core::event::ServerStatus::Missing => {
                    "jdtls is not installed (Settings › Languages & Frameworks › Language Servers)".to_owned()
                }
                ide_core::event::ServerStatus::Misconfigured | ide_core::event::ServerStatus::Crashed => {
                    server.status_message().unwrap_or_else(|| "jdtls cannot start".to_owned())
                }
                _ => format!("jdtls is not ready ({status:?})"),
            }));
        }
    }

    async fn jdtls_request(
        &self,
        path: &Path,
        method: &str,
        params: Value,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> IdeResult<Value> {
        let started = Instant::now();
        let (server, run) = self.jdtls(path, cancel).await?;
        let ready_ms = started.elapsed().as_millis();
        Self::jdtls_instance_request(&server, &run, method, params, timeout, cancel, ready_ms).await
    }

    async fn jdtls_instance_request(
        server: &Server,
        run: &Running,
        method: &str,
        params: Value,
        timeout: Duration,
        cancel: &CancellationToken,
        ready_ms: u128,
    ) -> IdeResult<Value> {
        let started = Instant::now();
        let phase = params.get("command").and_then(Value::as_str).unwrap_or(method).to_owned();
        let fut = run.peer.request::<Value, Value>(method, params, Some(cancel.clone()));
        let result = match tokio::time::timeout(timeout, fut).await {
            Ok(r) => r.map_err(|e| crate::rpc_err(&server.name, method, e)),
            Err(_) => Err(IdeError::new(
                ErrorKind::Protocol,
                format!(
                    "{SERVER}: {method} timed out after {} s; retry, or check that jdtls is not stuck",
                    timeout.as_secs()
                ),
            )),
        };
        tracing::info!(
            phase,
            ready_ms,
            request_ms = started.elapsed().as_millis(),
            success = result.is_ok(),
            "Java launch request"
        );
        result
    }

    /// `workspace/executeCommand` on the jdtls serving `path`.
    pub async fn jdtls_command(&self, path: &Path, command: &str, arguments: Vec<Value>) -> IdeResult<Value> {
        self.jdtls_command_cancellable(path, command, arguments, &CancellationToken::new()).await
    }

    /// Cancellable delegate commands for project-owned background services.
    pub async fn jdtls_command_cancellable(
        &self,
        path: &Path,
        command: &str,
        arguments: Vec<Value>,
        cancel: &CancellationToken,
    ) -> IdeResult<Value> {
        self.jdtls_request(
            path,
            "workspace/executeCommand",
            json!({ "command": command, "arguments": arguments }),
            COMMAND_TIMEOUT,
            cancel,
        )
        .await
    }

    /// The running jdtls instances of modules below a project root that has no build file and no
    /// jdtls of its own running: there the root's route would start another jdtls, which imports
    /// the modules again. Empty elsewhere, where the root's route is the one to take.
    fn running_module_jdtls(&self) -> Vec<Arc<Server>> {
        let jdtls: Vec<Arc<Server>> = self.servers.lock().iter().filter(|s| s.name == SERVER).cloned().collect();
        let root_live = jdtls.iter().any(|s| s.root == self.project_root && (s.running().is_some() || s.is_starting()));
        let root_marked = jdtls.iter().any(|s| {
            crate::launch::marked_root(&self.project_root, &self.project_root, &s.config.root_markers).is_some()
        });
        if root_live || root_marked {
            return Vec::new();
        }
        jdtls.into_iter().filter(|s| s.root.starts_with(&self.project_root) && s.running().is_some()).collect()
    }

    /// A command about `jdt:` class `uri`, sent to the jdtls that served the class (started again
    /// when it is down and the root's jdtls isn't running or starting) so the text and the commands
    /// about it come from one instance: another one's attachment may differ. The root's jdtls when
    /// no such instance exists, or when that one is not ready in time.
    pub(crate) async fn jdt_class_command(
        &self,
        uri: &str,
        provider: Option<Arc<Server>>,
        command: &str,
        arguments: Vec<Value>,
        cancel: &CancellationToken,
    ) -> IdeResult<Value> {
        let target = self.jdt_class_target(uri, provider, cancel).await?;
        let params = json!({ "command": command, "arguments": arguments });
        Self::jdtls_instance_request(
            &target.server,
            &target.run,
            "workspace/executeCommand",
            params,
            COMMAND_TIMEOUT,
            cancel,
            0,
        )
        .await
    }

    /// Picks a single instance and generation for a class operation with several requests.
    pub(crate) async fn jdt_class_target(
        &self,
        uri: &str,
        provider: Option<Arc<Server>>,
        cancel: &CancellationToken,
    ) -> IdeResult<Target> {
        let ready_by = ready_by();
        let root = || self.jdtls_server(&self.project_root);
        let tried = parking_lot::Mutex::new(None);
        let pick = || {
            // Down while the root's jdtls runs or starts: that one answers, as on `main`, rather
            // than this one being started again too.
            let server = provider.clone().or_else(|| self.jdt_text_server(uri)).filter(|s| {
                s.name == SERVER
                    && !s.cannot_start()
                    && self.servers.lock().iter().any(|registered| registered.id == s.id)
                    && (s.running().is_some()
                        || root().is_none_or(|r| r.id == s.id || (r.running().is_none() && !r.is_starting())))
            });
            tried.lock().clone_from(&server);
            server
        };
        let ready = match self.ready_jdtls(pick, ready_by, cancel).await {
            // Removed while it was awaited (e.g. a shared JDT LS workspace switch), it cannot
            // start, or not ready in time: the root's route, within what is left of that time.
            // Not when that route is this very instance, which would only be awaited again.
            Err(_)
                if !cancel.is_cancelled()
                    && tried.lock().as_ref().is_none_or(|s| root().is_none_or(|r| r.id != s.id)) =>
            {
                None
            }
            ready => ready?,
        };
        let (server, run) = match ready {
            Some(ready) => ready,
            None => self
                .ready_jdtls(root, ready_by, cancel)
                .await?
                .ok_or_else(|| IdeError::unavailable("no Java language server (jdtls) is configured"))?,
        };
        Ok(Target::new(server, run))
    }

    fn jdtls_server(&self, path: &Path) -> Option<Arc<Server>> {
        self.servers_for(&LanguageId::new("java"), path).into_iter().find(|s| s.name == SERVER)
    }

    /// Whether jdtls is among the Java servers serving `path` right now. A `fallback` jdtls
    /// only appears here once every server before it has given up, so this is false while
    /// another server (java-analyzer by default) owns Java.
    pub fn jdtls_serves(&self, path: &Path) -> bool {
        self.jdtls_server(path).is_some()
    }

    /// Whether no jdtls serves `path` and none comes back by itself: not configured, not
    /// installed, stopped on request or given up on.
    pub fn jdtls_stopped(&self, path: &Path) -> bool {
        self.jdtls_server(path).is_none_or(|s| s.is_stopped())
    }

    /// Whether [`Self::wait_jdtls_imported`] would return at once.
    pub fn jdtls_imported(&self, path: &Path) -> bool {
        self.jdtls_server(path).is_some_and(|s| {
            s.running().is_some_and(|run| !crate::java_project::reports_import(&s) || s.java_ready(run.generation))
        })
    }

    /// Waits until the jdtls serving `path`, started if needed, imported the project: it holds
    /// commands until then, so their timeout would count the import. Past `deadline` this
    /// returns as well, for a server that never reports its import.
    pub async fn wait_jdtls_imported(
        &self,
        path: &Path,
        deadline: tokio::time::Instant,
        cancel: &CancellationToken,
    ) -> IdeResult<()> {
        loop {
            let (server, run) = self.jdtls(path, cancel).await?;
            if !crate::java_project::reports_import(&server) {
                return Ok(());
            }
            let imported = tokio::time::timeout_at(deadline, server.wait_java_ready(run.generation));
            match cancellable_wait(cancel, imported).await? {
                Ok(true) => return Ok(()),
                Ok(false) if server.is_stopped() => {
                    return Err(IdeError::unavailable("jdtls stopped before it imported the project"));
                }
                Ok(false) => {}
                Err(_) => {
                    tracing::warn!("jdtls: no ServiceReady yet; sending commands anyway");
                    return Ok(());
                }
            }
        }
    }

    /// Like [`jdtls_command`](Self::jdtls_command), retried while the project is still importing.
    async fn jdtls_project_command(
        &self,
        path: &Path,
        command: &str,
        arguments: Vec<Value>,
        cancel: &CancellationToken,
    ) -> IdeResult<Value> {
        let deadline = Instant::now() + IMPORT_WAIT;
        loop {
            match self.jdtls_command_cancellable(path, command, arguments.clone(), cancel).await {
                Err(e) if not_imported(&e) && Instant::now() < deadline => {
                    // An import that failed on the build file won't finish by waiting.
                    if let Some(unconfigured) = self.unconfigured_module(path, cancel).await? {
                        return Err(unconfigured);
                    }
                    tracing::debug!("{command}: {e}; waiting for the project import");
                    cancellable_wait(cancel, tokio::time::sleep(Duration::from_millis(1500))).await?;
                }
                r => return r,
            }
        }
    }

    /// Why jdtls has no Java project for the module at `path`, when its build files say so.
    async fn unconfigured_module(&self, path: &Path, cancel: &CancellationToken) -> IdeResult<Option<IdeError>> {
        let (server, _) = self.jdtls(path, cancel).await?;
        let problems = build_file_errors(&server.diagnostics_snapshot(), &self.project_root, path);
        Ok((!problems.is_empty()).then(|| IdeError {
            kind: ErrorKind::InvalidInput,
            message: format!("{SERVER}: {} is not a Java project: {}", path.display(), problems.join("; ")),
            data: Some(ErrorData::JavaBuildProblems { problems }),
        }))
    }

    fn running_java_projects<'a>(&self, files: &'a [PathBuf]) -> Vec<(Target, Vec<&'a Path>)> {
        let java = LanguageId::new("java");
        let mut targets = HashMap::new();
        for file in files {
            if let Some(server) = self.servers_for(&java, file).into_iter().find(|s| s.name == SERVER)
                && let Some(run) = server.running()
            {
                let (_, paths) = targets.entry(server.id).or_insert_with(|| (Target::new(server, run), Vec::new()));
                paths.push(file.as_path());
            }
        }
        targets.into_values().collect()
    }

    /// Re-imports projects even when their build files did not change. Wait for
    /// the Maven configuration job when a source refresh depends on its binaries.
    pub async fn java_update_project_configs(
        &self,
        files: &[PathBuf],
        wait: Option<&CancellationToken>,
    ) -> IdeResult<()> {
        const UPDATE: &str = "openidea.java.updateProjectConfigurations";
        let mut result = Ok(());
        for (target, paths) in self.running_java_projects(files) {
            let run = &target.run;
            let uris: Vec<_> = paths.iter().map(|path| crate::path_to_uri_string(path)).collect();
            let supports_wait = run.caps.read().commands().iter().any(|command| command == UPDATE);
            let updated = match wait.filter(|_| supports_wait) {
                Some(cancel) => self
                    .jdtls_request(
                        paths[0],
                        "workspace/executeCommand",
                        json!({ "command": UPDATE, "arguments": uris }),
                        BUILD_TIMEOUT,
                        cancel,
                    )
                    .await
                    .map(|_| ()),
                None => {
                    let identifiers: Vec<_> = uris.into_iter().map(|uri| json!({ "uri": uri })).collect();
                    run.peer
                        .notify("java/projectConfigurationsUpdate", json!({ "identifiers": identifiers }))
                        .map_err(|e| crate::rpc_err(SERVER, "java/projectConfigurationsUpdate", e))
                }
            };
            result = result.and(updated);
        }
        result
    }

    /// Asks jdtls to re-read library archives replaced in place.
    pub async fn java_refresh_archives(&self, files: &[PathBuf], archives: &HashSet<PathBuf>) -> IdeResult<()> {
        let mut targets: Vec<_> = self.running_java_projects(files).into_iter().map(|(target, _)| target).collect();
        for doc in self.docs.lock().values() {
            if !crate::virtual_doc::archive(doc.uri.as_str()).is_some_and(|archive| archives.contains(&archive)) {
                continue;
            }
            if let Some(server) = doc.jdt_provider()
                && !targets.iter().any(|target| target.server.id == server.id)
                && let Some(run) = server.running()
            {
                targets.push(Target::new(server, run));
            }
        }
        let mut archives: Vec<_> = archives.iter().map(|a| Value::String(a.to_string_lossy().into_owned())).collect();
        archives.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
        let mut result = Ok(());
        let cancel = CancellationToken::new();
        for target in targets {
            let refreshed = Self::jdtls_instance_request(
                &target.server,
                &target.run,
                "workspace/executeCommand",
                json!({ "command": "openidea.java.refreshArchives", "arguments": archives }),
                COMMAND_TIMEOUT,
                &cancel,
                0,
            )
            .await;
            result = result.and(refreshed.map(|_| ()));
        }
        result
    }

    /// Drops the sources jdtls decompiled: it keeps them by path, also when the class file is built
    /// again.
    pub(crate) async fn clear_decompiled(&self, target: &Target) {
        // Any archive makes the command drop them.
        let params = json!({ "command": "openidea.java.refreshArchives", "arguments": ["recompiled.class"] });
        let cancel = CancellationToken::new();
        let request = Self::jdtls_instance_request(
            &target.server,
            &target.run,
            "workspace/executeCommand",
            params,
            COMMAND_TIMEOUT,
            &cancel,
            0,
        );
        if let Err(e) = request.await {
            tracing::debug!("openidea.java.refreshArchives: {e}");
        }
    }

    /// Pause autobuild before resolving the launch classpath. That query takes the
    /// Java project's workspace scheduling rule, draining the interrupted autobuild.
    /// Keep this guard until Maven outputs have been copied out of JDT's reach.
    pub async fn java_external_build(&self, path: &Path, cancel: &CancellationToken) -> IdeResult<JavaExternalBuild> {
        let (server, run) = self.jdtls(path, cancel).await?;
        let coordinator = self.java_build_coordinator.read().clone();
        let permit = coordinator.acquire(&server, run.generation, cancel).await?;
        let lock = cancellable_wait(cancel, server.java_build_lock.clone().lock_owned()).await?;
        if !server.is_live(run.generation) {
            return Err(IdeError::unavailable("Java workspace stopped before building"));
        }
        server.java_autobuild_suspended.store(true, std::sync::atomic::Ordering::SeqCst);
        let guard = JavaExternalBuild { server, run, _lock: lock, _permit: permit };
        let settings = crate::handler::all_settings(&guard.server.effective_config());
        guard
            .run
            .peer
            .notify("workspace/didChangeConfiguration", json!({ "settings": settings }))
            .map_err(|e| crate::rpc_err(SERVER, "workspace/didChangeConfiguration", e))?;
        Ok(guard)
    }

    /// Incremental build of the jdtls workspace (`java/buildWorkspace`), so
    /// class files are up to date before a launch.
    /// `full` asks jdtls for a clean build (`java/buildWorkspace(true)`, IDEA's Rebuild).
    pub async fn java_build(&self, path: &Path, full: bool, cancel: &CancellationToken) -> IdeResult<JavaBuildStatus> {
        let (server, run) = self.jdtls(path, cancel).await?;
        let coordinator = self.java_build_coordinator.read().clone();
        let mut permit = coordinator.acquire(&server, run.generation, cancel).await?;
        let _lock = cancellable_wait(cancel, server.java_build_lock.lock()).await?;
        permit.started(&run);
        let request = || {
            Self::jdtls_instance_request(&server, &run, "java/buildWorkspace", json!(full), BUILD_TIMEOUT, cancel, 0)
        };
        let mut v = request().await?;
        // The first build can finish the Maven import before ServiceReady is handled.
        let changed = cancellable_wait(cancel, self.java_configure_compiler(&server, &run)).await??;
        // ServiceReady can update the options concurrently with that first build.
        let recheck = v.as_i64() == Some(2)
            && compiler_defaults(&server.effective_config()).as_object().is_some_and(|o| !o.is_empty());
        if changed || recheck {
            v = request().await?;
        }
        let status = JavaBuildStatus::from_code(v.as_i64().unwrap_or(0));
        if status != JavaBuildStatus::Cancelled {
            permit.finished();
        }
        Ok(status)
    }

    /// Runtime (`test == false`) or test classpath of the project containing `path`.
    pub async fn java_classpath(
        &self,
        path: &Path,
        test: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<JavaClasspath> {
        let v = self
            .jdtls_project_command(path, "java.project.getClasspaths", classpath_arguments(path, test), cancel)
            .await?;
        Ok(parse_classpaths(&v))
    }

    /// Maven's output folder → the folder jdtls compiles those sources into. Classpaths name the
    /// former (which this creates when missing, or they would leave it out), so only a launch of
    /// the classes jdtls compiled needs the latter.
    async fn java_compiler_outputs(
        &self,
        module: &Path,
        cancel: &CancellationToken,
    ) -> IdeResult<HashMap<String, String>> {
        let (_, run) = self.jdtls(module, cancel).await?;
        if !run.caps.read().commands().iter().any(|command| command == COMPILER_OUTPUTS) {
            return Ok(HashMap::new());
        }
        let v = self.jdtls_project_command(module, COMPILER_OUTPUTS, Vec::new(), cancel).await?;
        serde_json::from_value(v).map_err(|e| IdeError::internal(format!("{COMPILER_OUTPUTS}: {e}")))
    }

    /// The JDK home jdtls uses for the project containing `path`.
    pub async fn java_vm_location(&self, path: &Path, cancel: &CancellationToken) -> IdeResult<Option<PathBuf>> {
        let uri = crate::uri::path_to_uri_string(path);
        let v = self
            .jdtls_project_command(
                path,
                "java.project.getSettings",
                vec![json!(uri), json!(["org.eclipse.jdt.ls.core.vm.location"])],
                cancel,
            )
            .await?;
        Ok(parse_vm_location(&v))
    }

    /// Builds (when asked), then resolves the classpath and JDK of the module at `module`.
    /// The classpath queries take the module's workspace scheduling rule like the build
    /// commands do, so they run under the build lock; pass `build_lock_held` when the caller
    /// already holds it (the delegated external build), or the wait would deadlock.
    pub async fn java_launch(
        &self,
        module: &Path,
        test: bool,
        build: bool,
        full_build: bool,
        build_lock_held: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<JavaLaunchInfo> {
        let build = if build { Some(self.java_build(module, full_build, cancel).await?) } else { None };
        if build == Some(JavaBuildStatus::Cancelled) {
            return Err(IdeError::cancelled());
        }
        let (outputs, cp, java_home) = {
            let (server, _) = self.jdtls(module, cancel).await?;
            let _lock = if build_lock_held {
                None
            } else {
                Some(cancellable_wait(cancel, server.java_build_lock.lock()).await?)
            };
            // Maven writes its own output in a delegated build.
            let outputs =
                if build_lock_held { HashMap::new() } else { self.java_compiler_outputs(module, cancel).await? };
            let cp = match self.java_classpath(module, test, cancel).await {
                Ok(cp) => Some(cp),
                Err(e)
                    if e.kind == ErrorKind::Cancelled
                        || matches!(e.data, Some(ErrorData::JavaBuildProblems { .. })) =>
                {
                    return Err(e);
                }
                Err(e) => match self.unconfigured_module(module, cancel).await? {
                    // The build "fails" on the build file's errors alone, with no compile errors to show.
                    Some(unconfigured) => return Err(unconfigured),
                    None if matches!(build, Some(JavaBuildStatus::WithErrors | JavaBuildStatus::Failed)) => {
                        tracing::debug!("java.project.getClasspaths: {e}; retaining all compile errors");
                        None
                    }
                    None => return Err(e),
                },
            };
            let java_home = match self.java_vm_location(module, cancel).await {
                Ok(home) => home,
                Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
                Err(e) => {
                    tracing::debug!("java.project.getSettings: {e}");
                    None
                }
            };
            (outputs, cp, java_home)
        };
        // An output folder deleted outside the IDE (`mvn clean` in a terminal) leaves JDT's
        // incremental state current: the build compiles nothing and the launch fails with
        // NoClassDefFoundError. Rebuild fully, once per folder that stays missing.
        let missing = match (build, &cp) {
            (Some(_), Some(found)) if !full_build && !build_lock_held => {
                let (server, _) = self.jdtls(module, cancel).await?;
                let absent = server.java_absent_outputs.lock();
                missing_outputs(found, &self.project_root)
                    .into_iter()
                    .filter(|p| !absent.contains(p) && !outputs.contains_key(&*p.to_string_lossy()))
                    .collect()
            }
            _ => Vec::new(),
        };
        let (build, cp) = if missing.is_empty() {
            (build, cp)
        } else {
            tracing::info!(?missing, "Java output folders are missing; rebuilding the workspace");
            let rebuilt = self.java_build(module, true, cancel).await?;
            if rebuilt == JavaBuildStatus::Cancelled {
                return Err(IdeError::cancelled());
            }
            let (server, _) = self.jdtls(module, cancel).await?;
            let fresh = {
                let _lock = cancellable_wait(cancel, server.java_build_lock.lock()).await?;
                self.java_classpath(module, test, cancel).await
            };
            let cp = match fresh {
                Ok(fresh) => Some(fresh),
                Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
                Err(e) => {
                    tracing::debug!("java.project.getClasspaths after rebuild: {e}");
                    cp
                }
            };
            if let Some(cp) = &cp {
                server.java_absent_outputs.lock().extend(missing_outputs(cp, &self.project_root));
            }
            (Some(rebuilt), cp)
        };
        let (errors, error_count, scoped) = match (build, build_lock_held) {
            (Some(JavaBuildStatus::WithErrors | JavaBuildStatus::Failed), _) | (None, true) => {
                let scope_module = module.to_path_buf();
                let cp = cp.clone();
                let scope = tokio::task::spawn_blocking(move || LaunchScope::new(&scope_module, test, cp.as_ref()))
                    .await
                    .map_err(|e| IdeError::internal(e.to_string()))?;
                let scoped = scope.roots.is_some();
                let (errors, count) = cancellable_wait(cancel, self.java_compile_errors(module, scope)).await??;
                (errors, count, scoped)
            }
            _ => (Vec::new(), 0, false),
        };
        let build = if build.is_none() && build_lock_held && error_count > 0 {
            Some(JavaBuildStatus::WithErrors)
        } else if build == Some(JavaBuildStatus::WithErrors) && error_count == 0 && scoped {
            Some(JavaBuildStatus::Succeeded)
        } else {
            build
        };
        let mut cp = cp.unwrap_or_default();
        if build.is_some() {
            insert_compiler_outputs(&mut cp.class_paths, &outputs);
            insert_compiler_outputs(&mut cp.module_paths, &outputs);
        }
        Ok(JavaLaunchInfo {
            build,
            project_root: cp.project_root,
            class_paths: cp.class_paths,
            module_paths: cp.module_paths,
            output_dirs: Vec::new(),
            written_classes: Vec::new(),
            path_list_separator: if cfg!(windows) { ";" } else { ":" }.into(),
            java_home: java_home.map(Into::into),
            java_exec: None,
            shorten_command_line: None,
            errors,
            error_count,
            hints: Vec::new(),
        })
    }

    /// Wait for late build markers only when no error diagnostics have arrived yet.
    async fn java_compile_errors(&self, module: &Path, scope: LaunchScope) -> IdeResult<(Vec<JavaCompileError>, u32)> {
        let (server, _) = self.jdtls(module, &CancellationToken::new()).await?;
        let diagnostics = server.diagnostics_snapshot();
        let has_errors = diagnostics.iter().any(|(_, d)| d.severity == Some(lsp_types::DiagnosticSeverity::ERROR));
        let diagnostics = if has_errors {
            diagnostics
        } else {
            let _ = tokio::time::timeout(ERRORS_WAIT, server.published_notify.notified()).await;
            server.diagnostics_snapshot()
        };
        tokio::task::spawn_blocking(move || launch_compile_errors(&scope, diagnostics))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))
    }

    /// jdtls' document for class file `entry` of archive `jar`, from its Java model. With
    /// `any_archive`, the one class of that name the model has when it knows `jar` by another path.
    pub(crate) async fn archive_class(&self, jar: PathBuf, entry: String, any_archive: bool) -> IdeResult<String> {
        let cancel = CancellationToken::new();
        let entry =
            entry.strip_prefix("META-INF/versions/").and_then(|s| s.split_once('/').map(|(_, s)| s)).unwrap_or(&entry);
        let class = entry.strip_suffix(".class");
        // A module's jdtls already knows its dependencies: ask the running ones for this very jar
        // first. Another jar's class of that name may be the wrong version: only the root decides.
        let modules = self.running_module_jdtls();
        if !modules.is_empty()
            && let Some(class) = class
            && let Ok(uri) = self.pick_archive_class(Some(modules), &jar, class, false, cancel.clone()).await
        {
            return Ok(uri);
        }
        self.jdtls(&self.project_root, &cancel).await?;
        let class = class.ok_or_else(|| IdeError::not_found("expected a class file"))?;
        self.pick_archive_class(None, &jar, class, any_archive, cancel).await
    }

    /// Asks `servers`, or every server.
    async fn pick_archive_class(
        &self,
        servers: Option<Vec<Arc<Server>>>,
        jar: &Path,
        class: &str,
        any_archive: bool,
        cancel: CancellationToken,
    ) -> IdeResult<String> {
        let outer = class.split('$').next().unwrap_or(class);
        let (package, name) = outer.rsplit_once('/').unwrap_or(("", outer));
        let query = outer.replace('/', ".");
        let servers = servers.unwrap_or_else(|| self.servers.lock().clone());
        let symbols = self.workspace_symbols_of(servers, &query, cancel).await?;
        let package = package.replace('/', ".");
        let name = name.to_owned();
        let outer = outer.to_owned();
        let jar = jar.to_path_buf();
        tokio::task::spawn_blocking(move || {
            let uris = symbols.into_iter().filter_map(|s| s.location.uri);
            crate::virtual_doc::pick_class(uris, &jar, &package, &name, any_archive)
                .ok_or_else(|| IdeError::not_found(format!("jdtls could not resolve {} in {}", outer, jar.display())))
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
    }

    /// Resolve a disk/archive class to the server's class document, opened decompiled.
    /// Archive URIs must come from JDT's Java model: fabricated handles cannot map debug lines.
    /// A class in an output directory opens as itself even when its project source exists:
    /// the user asked for the compiled class, not the file it was built from.
    pub(crate) async fn jdtls_class_file(&self, path: &Path, archive: Option<(PathBuf, String)>) -> IdeResult<String> {
        if let Some((jar, entry)) = archive {
            return self.archive_class(jar, entry, false).await;
        }
        let cancel = CancellationToken::new();
        self.jdtls(self.jdtls_class_route(path, false), &cancel).await?;
        // classFileContents accepts file URIs for classes outside the Java model.
        Ok(crate::uri::path_to_uri_string(path))
    }

    /// Starts (or reuses) java-debug's DAP server inside jdtls and returns its port.
    pub async fn java_debug_server(&self, path: &Path) -> IdeResult<u16> {
        // Version 2 hands out a session token; older java-debug ignores the argument.
        let args = vec![json!(json!({ "protocolVersion": 2 }).to_string())];
        let v = self.jdtls_command(path, "vscode.java.startDebugSession", args).await.map_err(|e| {
            if missing_bundle(&e) {
                IdeError::unavailable("the Java debugger (java-debug) is not loaded into jdtls")
            } else {
                e
            }
        })?;
        // Hot code replace after each (auto-)build; errors only cost the feature.
        let settings = json!({ "debugSupportOnDecompiledSource": "on", "hotCodeReplace": "auto", "showStaticVariables": false, "showQualifiedNames": false,
            "showLogicalStructure": true, "showToString": true, "maxStringLength": 0,
            // java-debug NPEs on a missing level (java.util.logging names).
            "logLevel": "WARNING" });
        if let Err(e) =
            self.jdtls_command(path, "vscode.java.updateDebugSettings", vec![json!(settings.to_string())]).await
            && e.kind != ErrorKind::Cancelled
        {
            tracing::debug!("vscode.java.updateDebugSettings: {e}");
        }
        let (port, token) = parse_debug_server(&v)
            .ok_or_else(|| IdeError::new(ErrorKind::Protocol, format!("unexpected debug server port: {v}")))?;
        self.debug_servers.lock().insert(port, (path.to_path_buf(), token));
        Ok(port)
    }

    /// The name jdtls imported the Java project of `path` under, as java-debug reports it for the
    /// main classes there. jdtls names a Maven project after a configurable template
    /// (`[groupId]-[artifactId]` since 1.64), so the name can't be derived from the POM.
    pub async fn java_project_name(&self, path: &Path, main_class: Option<&str>) -> IdeResult<Option<String>> {
        let uri = crate::uri::path_to_uri_string(path);
        let v = self.jdtls_command(path, "vscode.java.resolveMainClass", vec![json!(uri)]).await?;
        Ok(parse_main_class_project(&v, main_class))
    }

    /// The module path whose jdtls started the debug server on `port`.
    pub fn java_debug_server_module(&self, port: u16) -> Option<PathBuf> {
        self.debug_servers.lock().get(&port).map(|(module, _)| module.clone())
    }

    /// The Auto mode's proxy for a program that the debug server on `port` launches with the
    /// variables `own` names: java-debug adds them to the environment of its jdtls, which runs
    /// without that proxy but may have the user's.
    pub fn java_debug_auto_proxy(&self, port: u16, own: &[String]) -> Vec<(String, String)> {
        let Some(module) = self.java_debug_server_module(port) else { return Vec::new() };
        let Some(server) = self.jdtls_server(&module) else { return Vec::new() };
        let names = server.instance_config().env.into_keys().chain(own.iter().cloned());
        ide_core::process::auto_proxy_vars_in(&server.root, names)
    }

    /// The token a connection to the debug server on `port` presents first (java-debug 0.60.1+).
    pub fn java_debug_server_token(&self, port: u16) -> Option<String> {
        self.debug_servers.lock().get(&port).and_then(|(_, token)| token.clone())
    }
}

/// m2e couldn't compute a build plan because a build plugin (or one of its dependencies) doesn't
/// resolve, e.g. a default version a company mirror lacks: "Plugin g:a:v or one of its dependencies
/// could not be resolved", without the repository details that follow.
fn unresolved_build_plugin(message: &str) -> Option<&str> {
    let (_, message) = message.split_once("Could not calculate build plan:")?;
    const UNRESOLVED: &str = "could not be resolved";
    let reason = match message.find(UNRESOLVED) {
        Some(end) => &message[..end + UNRESOLVED.len()],
        None => message.lines().next().unwrap_or(message),
    };
    Some(reason.trim().trim_end_matches(':'))
}

const BUILD_PLAN_FIX: &str =
    "make it available in your Maven repository or mirror, or set a version the repository has in pom.xml.";

/// The error m2e puts on a `pom.xml` whose build plan can't be computed, as (plugin, notification
/// body). A plugin the Java configuration needs (`maven-compiler-plugin`) leaves the module without
/// it, so navigation finds nothing, with only this marker to tell.
pub(crate) fn build_plan_failure(
    path: &Path,
    root: &Path,
    diagnostics: &[lsp_types::Diagnostic],
) -> Option<(String, String)> {
    if path.file_name()? != "pom.xml" {
        return None;
    }
    let reason = diagnostics
        .iter()
        .filter(|d| d.severity == Some(lsp_types::DiagnosticSeverity::ERROR))
        .find_map(|d| unresolved_build_plugin(&d.message))?;
    let body = format!(
        "{}: {reason}. Java navigation and completion may not work in this module until Maven resolves it: {BUILD_PLAN_FIX}",
        path.strip_prefix(root).unwrap_or(path).display(),
    );
    Some((reason.to_owned(), body))
}

/// The same failure when m2e only logs it: an unresolved plugin of the build itself (such as
/// `maven-resources-plugin`) fails the import's last step and every build, but marks no file.
pub(crate) fn logged_build_plan_failure(message: &str) -> Option<(String, String)> {
    let reason = unresolved_build_plugin(message.lines().take(2).collect::<Vec<_>>().join("\n").as_str())?.to_owned();
    let body = format!(
        "{reason}. Maven can't build this project in the IDE, and Java navigation and completion may be incomplete until it resolves: {BUILD_PLAN_FIX}"
    );
    Some((reason, body))
}

/// How long a failed Gradle sync waits for jdtls' incompatible-JDK message (sent a few ms later).
const GRADLE_JDK_MESSAGE_WAIT: std::time::Duration = std::time::Duration::from_millis(1500);

/// Buildship's log when a Gradle sync fails ("Synchronize project app failed due to an error
/// connecting to the Gradle build.", then the stack trace), as (project, notification body).
/// jdtls logs it below error level, so without this the import fails silently: every Java file
/// shows unresolved types and nothing says why. The deepest `Caused by` is the build's own error.
pub(crate) fn gradle_sync_failure(message: &str) -> Option<(String, String)> {
    let first = message.lines().next()?;
    let (_, rest) = first.split_once("Synchronize project ")?;
    let (project, _) = rest.split_once(" failed due to ")?;
    let cause = message
        .lines()
        .rev()
        .find_map(|l| l.trim_start().strip_prefix("Caused by: "))
        .or_else(|| message.lines().nth(1))
        .map(|l| match l.split_once(": ") {
            // `org.gradle.Some.Exception: what happened` → what happened
            Some((class, text)) if class.contains('.') && !class.contains(char::is_whitespace) => text,
            _ => l,
        })
        .map(str::trim)
        .filter(|c| !c.is_empty() && !c.starts_with("at "));
    const MAX: usize = 500;
    let cause = cause.map(|c| match c.char_indices().nth(MAX) {
        Some((end, _)) => format!("{}…", &c[..end]),
        None => c.to_owned(),
    });
    let body = match cause {
        Some(cause) => format!(
            "Gradle could not sync {project}. Java code insight may not work until the build syncs. Fix the build, then reload the Gradle project. Cause: {cause}"
        ),
        None => format!(
            "Gradle could not sync {project}. Java code insight may not work until the build syncs. Fix the build, then reload the Gradle project."
        ),
    };
    Some((project.to_owned(), body))
}

impl LspManager {
    /// A failed Gradle sync of `project` (see [`gradle_sync_failure`]), shown once. jdtls follows
    /// a sync that failed on an incompatible JDK with "Can't use Java … to import Gradle project
    /// …", which has its own notification with the fix; wait for it so that one is the only one.
    pub(crate) fn report_gradle_sync_failure(&self, (project, body): (String, String)) {
        let Some(me) = self.me.upgrade() else { return };
        self.runtime.spawn(async move {
            tokio::time::sleep(GRADLE_JDK_MESSAGE_WAIT).await;
            if me.shown_message_containing(SERVER, &format!(" to import Gradle project {project}")) {
                return;
            }
            if me.first_message(SERVER, &body) {
                me.sink().emit(ide_core::IdeEvent::Notify {
                    level: ide_core::event::NotifyLevel::Error,
                    title: "Gradle project sync failed".into(),
                    body: Some(body),
                });
            }
        });
    }

    /// JDT LS aborted its import with `message`: when reserved Windows device names
    /// below `root` are the cause, say which (once). The walk runs off the RPC thread.
    pub(crate) fn report_import_failure(&self, root: PathBuf, message: String) {
        let Some(me) = self.me.upgrade() else { return };
        self.runtime.spawn_blocking(move || {
            let Some(body) = reserved_names::import_failure_hint(&root, &message, cfg!(windows)) else { return };
            if me.first_message(SERVER, &body) {
                me.sink().emit(ide_core::IdeEvent::Notify {
                    level: ide_core::event::NotifyLevel::Error,
                    title: "Java project import failed".into(),
                    body: Some(body),
                });
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn java_config() -> ide_language::LanguageServerConfig {
        let language: ide_language::LanguageConfig =
            toml::from_str(include_str!("../../../languages/java.toml")).unwrap();
        language.language_servers.into_iter().find(|s| s.name == "jdtls").unwrap()
    }

    #[test]
    fn a_module_without_java_configuration_reports_its_build_file_errors() {
        let at = |path: &str, severity, message: &str| {
            let d = lsp_types::Diagnostic { severity: Some(severity), message: message.into(), ..Default::default() };
            (PathBuf::from(path), d)
        };
        use lsp_types::DiagnosticSeverity as S;
        let diagnostics = [
            at("/w/pom.xml", S::ERROR, "Non-resolvable import POM"),
            at(
                "/w/app-server/pom.xml",
                S::ERROR,
                "Could not calculate build plan: Plugin x:y:9.9.9 could not be resolved:\nFailure to find…",
            ),
            at("/w/app-server/pom.xml", S::WARNING, "Overriding managed version"),
            at("/w/app-server/src/main/java/Main.java", S::ERROR, "Main cannot be resolved"),
            at("/w/app-system/pom.xml", S::ERROR, "Another module's error"),
            at("/w/app-server/build.gradle", S::ERROR, "Could not run phased build action"),
        ];
        assert_eq!(
            build_file_errors(&diagnostics, Path::new("/w"), Path::new("/w/app-server")),
            [
                "app-server/pom.xml: Could not calculate build plan: Plugin x:y:9.9.9 could not be resolved",
                "app-server/build.gradle: Could not run phased build action",
                "pom.xml: Non-resolvable import POM",
            ]
        );
        assert!(build_file_errors(&diagnostics, Path::new("/w"), Path::new("/w/app-module")).len() == 1);
    }

    #[test]
    fn an_unresolvable_build_plugin_is_explained() {
        let diagnostic = |severity, message: &str| lsp_types::Diagnostic {
            severity: Some(severity),
            message: message.into(),
            ..Default::default()
        };
        let error = diagnostic(
            lsp_types::DiagnosticSeverity::ERROR,
            "CoreException: Could not calculate build plan: Plugin org.apache.maven.plugins:maven-compiler-plugin:3.13.0 or one of its dependencies could not be resolved: Failure to find org.apache.maven.plugins:maven-compiler-plugin:jar:3.13.0 in https://nexus.corp/repository/public",
        );
        let info = diagnostic(
            lsp_types::DiagnosticSeverity::INFORMATION,
            "Plugin execution not covered by lifecycle configuration",
        );
        let (root, pom) = (Path::new("/w"), Path::new("/w/app/pom.xml"));
        let (plugin, body) = build_plan_failure(pom, root, &[info.clone(), error.clone()]).unwrap();
        assert_eq!(
            plugin,
            "Plugin org.apache.maven.plugins:maven-compiler-plugin:3.13.0 or one of its dependencies could not be resolved"
        );
        assert!(body.starts_with(&format!("app/pom.xml: {plugin}. Java navigation")), "{body}");
        assert!(!body.contains("nexus.corp"));
        assert_eq!(build_plan_failure(pom, root, &[info]), None);
        assert_eq!(build_plan_failure(Path::new("/w/app/src/Main.java"), root, &[error]), None);
    }

    #[test]
    fn a_build_plan_failure_only_logged_is_explained() {
        // m2e's log when `maven-resources-plugin` is missing: no marker on pom.xml.
        let log = "Nov 11, 2026, 9:29:04 PM Failed to configure some Maven project(s)\n\
            org.eclipse.core.runtime.CoreException: Could not calculate build plan: Plugin org.apache.maven.plugins:maven-resources-plugin:3.4.0 or one of its dependencies could not be resolved:\n\
            \tThe following artifacts could not be resolved: org.apache.maven.plugins:maven-resources-plugin:pom:3.4.0 (absent): Could not transfer artifact from/to central (https://nexus.corp/repository/public)\n\
            \tat org.eclipse.m2e.core.internal.project.registry.MavenProjectFacade.lambda$5(MavenProjectFacade.java:550)\n\
            Caused by: org.apache.maven.plugin.PluginResolutionException: Could not calculate build plan: elsewhere";
        let (plugin, body) = logged_build_plan_failure(log).unwrap();
        assert_eq!(
            plugin,
            "Plugin org.apache.maven.plugins:maven-resources-plugin:3.4.0 or one of its dependencies could not be resolved"
        );
        assert!(body.starts_with(&format!("{plugin}. Maven can't build this project")), "{body}");
        assert!(!body.contains("nexus.corp"));
        // Only the message itself counts, not a cause deep in a stack trace.
        assert_eq!(
            logged_build_plan_failure(
                "Errors occurred during the build.\n\tat x\n\tat y\nCaused by: Could not calculate build plan: z"
            ),
            None
        );
    }

    #[test]
    fn a_failed_gradle_sync_is_explained_with_its_root_cause() {
        let log = "Nov 25, 2026, 2:00:14 PM Synchronize project repro failed due to an error connecting to the Gradle build.\n\
            org.gradle.tooling.BuildActionFailureException: The supplied phased action failed with an exception.\n\
            \tat org.gradle.tooling.internal.consumer.connection.PhasedActionAwareConsumerConnection.doRun(PhasedActionAwareConsumerConnection.java:58)\n\
            Caused by: org.gradle.api.plugins.InvalidPluginException: An exception occurred applying plugin request [id: 'war']\n\
            \tat x\n\
            Caused by: java.lang.IllegalArgumentException: Unable to determine constructor argument #2: missing parameter of type IdeArtifactRegistry, or no service of type IdeArtifactRegistry.\n\
            \tat org.gradle.groovy.scripts.DefaultScript.apply(DefaultScript.java:133)\n\
            \t... 12 more";
        let (project, body) = gradle_sync_failure(log).unwrap();
        assert_eq!(project, "repro");
        assert_eq!(
            body,
            "Gradle could not sync repro. Java code insight may not work until the build syncs. Fix the build, then reload the Gradle project. \
            Cause: Unable to determine constructor argument #2: missing parameter of type IdeArtifactRegistry, or no service of type IdeArtifactRegistry."
        );

        // Without a `Caused by`, the logged exception's own message.
        let (_, body) = gradle_sync_failure(
            "Synchronize project app failed due to an error in the referenced Gradle build.\n\
            org.gradle.tooling.BuildException: Could not run build action.\n\tat y",
        )
        .unwrap();
        assert!(body.ends_with(" Cause: Could not run build action."), "{body}");

        // A cause that is a plain sentence keeps its colons.
        let (_, body) = gradle_sync_failure(
            "Synchronize project app failed due to an error connecting to the Gradle build.\nx\nCaused by: Build failed: see above",
        )
        .unwrap();
        assert!(body.ends_with(" Cause: Build failed: see above"), "{body}");

        assert_eq!(gradle_sync_failure("Synchronizing projects\nCaused by: x.Y: z"), None);
        assert_eq!(gradle_sync_failure("Failed to configure some Maven project(s)"), None);
    }

    #[test]
    fn source_settings_preserve_java_defaults_and_library_resolution() {
        let mut cfg = java_config();
        configure_source_paths(&mut cfg, Some(vec!["src/main/java".into(), "tests".into()]));
        let settings = crate::handler::all_settings(&cfg);
        assert_eq!(settings["java"]["project"]["sourcePaths"], json!(["src/main/java", "tests"]));
        assert_eq!(settings["java"]["project"]["referencedLibraries"], json!(["lib/**/*.jar"]));
        assert_eq!(settings["java"]["autobuild"]["enabled"], true);
        assert_eq!(settings["java"]["contentProvider"]["preferred"], "fernflowerContentProvider");
        assert!(settings.get("bundles").is_none());
        assert!(settings.get("settings").is_none(), "didChangeConfiguration takes java settings directly");
    }

    #[test]
    fn unmarked_and_managed_source_models_are_not_overridden() {
        let mut cfg = java_config();
        let initial = cfg.clone();
        configure_source_paths(&mut cfg, None);
        assert_eq!(cfg, initial);
        assert!(crate::handler::all_settings(&cfg).pointer("/java/project/sourcePaths").is_none());
        configure_source_paths(&mut cfg, Some(vec!["custom".into()]));
        assert!(source_paths_removed(&cfg, &initial));
        assert!(!source_paths_removed(&initial, &cfg));
        let mut other = initial;
        other.name = "other".into();
        let initial = other.clone();
        configure_source_paths(&mut other, Some(vec!["custom".into()]));
        assert_eq!(other, initial);
    }

    #[test]
    fn maven_settings_change_requires_restart() {
        let mut current = java_config();
        current.settings = Some(json!({
            "java": {
                "maven": { "downloadSources": false, "updateSnapshots": false },
                "configuration": { "maven": { "userSettings": "/a/settings.xml" } }
            }
        }));
        let unchanged = current.clone();
        assert!(!maven_settings_changed(&current, &unchanged));

        let mut snapshots = current.clone();
        snapshots.settings.as_mut().unwrap()["java"]["maven"]["updateSnapshots"] = json!(true);
        assert!(maven_settings_changed(&current, &snapshots));

        let mut sources = current.clone();
        sources.settings.as_mut().unwrap()["java"]["maven"]["downloadSources"] = json!(true);
        assert!(maven_settings_changed(&current, &sources));

        let mut user_settings = current.clone();
        user_settings.settings.as_mut().unwrap()["java"]["configuration"]["maven"]["userSettings"] =
            json!("/b/settings.xml");
        assert!(maven_settings_changed(&current, &user_settings));

        current.name = "other".into();
        snapshots.name = "other".into();
        assert!(!maven_settings_changed(&current, &snapshots));
    }

    #[test]
    fn explicit_java_protocol_settings_override_defaults_in_either_shape() {
        for wrapped in [false, true] {
            let mut cfg = java_config();
            let settings = json!({"java": {"project": {"referencedLibraries": ["vendor/*.jar"]}}});
            cfg.settings = Some(if wrapped { json!({ "settings": settings }) } else { settings });
            configure_source_paths(&mut cfg, Some(vec!["custom".into()]));
            let settings = crate::handler::all_settings(&cfg);
            assert_eq!(settings["java"]["project"]["referencedLibraries"], json!(["vendor/*.jar"]));
            assert_eq!(settings["java"]["project"]["sourcePaths"], json!(["custom"]));
        }
    }

    #[test]
    fn run_without_an_editor_discovers_a_trigger_inside_its_source_roots() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src/demo/engine")).unwrap();
        let file = dir.path().join("src/demo/engine/Main.java");
        std::fs::write(&file, "package demo.engine; public class Main {}").unwrap();
        assert_eq!(source_trigger(dir.path(), &[json!("generated"), json!("src")]), Some(file));
        assert_eq!(source_trigger(dir.path(), &[json!("tests")]), None);
    }

    #[tokio::test]
    async fn cancellation_ends_a_pending_wait() {
        let cancel = CancellationToken::new();
        let waiting = cancellable_wait(&cancel, std::future::pending::<()>());
        let cancelling = async {
            tokio::task::yield_now().await;
            cancel.cancel();
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(1), async { tokio::join!(waiting, cancelling) })
            .await
            .expect("cancelled wait must finish");
        assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    }

    #[tokio::test]
    async fn a_fallback_jdtls_hidden_behind_an_available_server_is_not_said_to_serve() {
        let tmp = tempfile::tempdir().unwrap();
        let languages = Arc::new(ide_language::LanguageRegistry::load(None).unwrap());
        let manager = LspManager::new(tmp.path().to_owned(), languages, Arc::new(|_: ide_core::IdeEvent| {}));
        let module = tmp.path().join("module");
        std::fs::create_dir_all(&module).unwrap();
        std::fs::write(module.join("pom.xml"), "<project/>").unwrap();
        let file = module.join("A.kt");
        // Default order: the java-analyzer route stands before jdtls, so the `fallback`
        // rule hides jdtls even before anything was launched.
        assert!(!manager.jdtls_serves(&file), "jdtls is a fallback behind java-analyzer");
        manager.set_servers_hook(Box::new(|language, servers| {
            servers
                .iter()
                .filter(|s| language.as_str() != "java" || s.name != "java-analyzer")
                .cloned()
                .map(|mut s| {
                    if s.name == "jdtls" {
                        s.fallback = false;
                    }
                    s
                })
                .collect()
        }));
        assert!(manager.jdtls_serves(&file), "with java-analyzer out of the way, jdtls serves the file");
    }

    #[test]
    fn launch_errors_are_sorted_and_capped() {
        let diag = |line: u32, severity, message: &str| lsp_types::Diagnostic {
            range: lsp_types::Range::new(lsp_types::Position::new(line, 4), lsp_types::Position::new(line, 9)),
            severity: Some(severity),
            message: message.into(),
            ..Default::default()
        };
        let (errors, count) = compile_errors(
            vec![
                (PathBuf::from("/p/B.java"), diag(1, lsp_types::DiagnosticSeverity::ERROR, "b")),
                (PathBuf::from("/p/A.java"), diag(9, lsp_types::DiagnosticSeverity::ERROR, "a2\nmore")),
                (PathBuf::from("/p/A.java"), diag(2, lsp_types::DiagnosticSeverity::WARNING, "warning")),
                (PathBuf::from("/p/A.java"), diag(3, lsp_types::DiagnosticSeverity::ERROR, "a1")),
            ],
            2,
        );
        assert_eq!(count, 3);
        let shown: Vec<(u32, u32, &str)> = errors.iter().map(|e| (e.line, e.column, e.message.as_str())).collect();
        assert_eq!(shown, [(4, 5, "a1"), (10, 5, "a2")]);
    }

    #[test]
    fn compiler_defaults_require_redirected_metadata_and_respect_server_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("compiler defaults 测试.prefs");
        std::fs::write(&file, format!("{}=warning\n{}=ignore\nother=error\n", ACCESS_OPTIONS[0], ACCESS_OPTIONS[1]))
            .unwrap();
        let mut cfg: ide_language::LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
        let with_url = |cfg: &mut ide_language::LanguageServerConfig, url: String| {
            cfg.initialization_options =
                Some(toml::Value::try_from(json!({"settings": {"java": {"settings": {"url": url}}}})).unwrap());
        };
        with_url(&mut cfg, crate::uri::path_to_uri_string(&file));
        assert_eq!(compiler_defaults(&cfg), json!({}));
        for prefix in ["", "--jvm-arg="] {
            cfg.args = vec![format!("{prefix}-Djava.import.generatesMetadataFilesAtProjectRoot=false")];
            assert_eq!(compiler_defaults(&cfg), json!({ACCESS_OPTIONS[0]: "warning", ACCESS_OPTIONS[1]: "ignore"}));
        }
        with_url(&mut cfg, file.to_string_lossy().into_owned());
        assert_eq!(
            compiler_defaults(&cfg),
            json!({ACCESS_OPTIONS[0]: "warning", ACCESS_OPTIONS[1]: "ignore"}),
            "a path"
        );
        cfg.args.push("--jvm-arg=-Djava.import.generatesMetadataFilesAtProjectRoot=true".into());
        assert_eq!(compiler_defaults(&cfg), json!({}), "the final JVM property wins");
        cfg.args.pop();
        cfg.settings = Some(json!({"java": {"settings": {"url": "https://example.invalid/custom.prefs"}}}));
        assert_eq!(compiler_defaults(&cfg), json!({}), "explicit server settings win");
    }

    #[test]
    fn project_settings_are_never_updated_on_disk() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(!cache_owned_maven_settings(root));
        std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
        assert!(cache_owned_maven_settings(root));
        let lsp_uri = crate::uri::path_to_uri_string(root);
        let java_uri = lsp_uri.replacen("file://", "file:", 1);
        for uri in [lsp_uri, java_uri] {
            assert_eq!(crate::uri::uri_to_path(&uri).as_deref(), Some(root));
            assert!(cache_owned_maven_settings(&crate::uri::uri_to_path(&uri).unwrap()));
        }
        std::fs::create_dir(root.join(".settings")).unwrap();
        assert!(!cache_owned_maven_settings(root), "even unrelated Eclipse settings belong to the project");
        let prefs = root.join(".settings/org.eclipse.jdt.core.prefs");
        std::fs::write(&prefs, format!("{}=error\n", ACCESS_OPTIONS[0])).unwrap();
        assert!(!cache_owned_maven_settings(root));
        assert_eq!(std::fs::read_to_string(prefs).unwrap(), format!("{}=error\n", ACCESS_OPTIONS[0]));
    }

    #[test]
    fn a_failed_gradle_sync_keeps_its_cause_on_one_line() {
        let marker = "The supplied phased action failed with an exception.\n\
            A problem occurred configuring root project 'app'.\n\
            A problem occurred evaluating root project 'app'.\n\
            missing generated schema";
        assert_eq!(
            launch_message(marker),
            "The supplied phased action failed with an exception. Cause: missing generated schema"
        );
        assert_eq!(
            launch_message("The supplied phased action failed with an exception."),
            "The supplied phased action failed with an exception."
        );
        // Other messages keep their first line only.
        assert_eq!(launch_message("x cannot be resolved\nmore detail"), "x cannot be resolved");
    }

    #[test]
    fn access_warnings_do_not_hide_real_compile_errors() {
        let path = PathBuf::from("src/Main.java");
        let restriction =
            "Access restriction: The type 'BASE64Decoder' is not accessible (restriction on required library rt.jar)";
        let diagnostic = |severity, message: &str| lsp_types::Diagnostic {
            severity: Some(severity),
            message: message.into(),
            ..Default::default()
        };
        let warnings: Vec<_> = [restriction, "The type 'BASE64Encoder' is discouraged"]
            .into_iter()
            .map(|message| (path.clone(), diagnostic(lsp_types::DiagnosticSeverity::WARNING, message)))
            .collect();
        assert_eq!(compile_errors(warnings.clone(), 10), (Vec::new(), 0));
        let mut diagnostics = warnings;
        diagnostics.push((
            path.clone(),
            diagnostic(lsp_types::DiagnosticSeverity::ERROR, "Missing cannot be resolved to a type"),
        ));
        let (errors, count) = compile_errors(diagnostics, 10);
        assert_eq!(count, 1);
        assert_eq!(errors[0].message, "Missing cannot be resolved to a type");
        // A project's explicit error severity must still be respected.
        let (_, count) =
            compile_errors(vec![(path, diagnostic(lsp_types::DiagnosticSeverity::ERROR, restriction))], 10);
        assert_eq!(count, 1);
    }

    fn error_at(path: impl Into<PathBuf>) -> (PathBuf, lsp_types::Diagnostic) {
        (
            path.into(),
            lsp_types::Diagnostic {
                severity: Some(lsp_types::DiagnosticSeverity::ERROR),
                message: "boom".into(),
                ..Default::default()
            },
        )
    }

    #[test]
    fn launch_errors_include_dependencies_but_only_the_launched_modules_tests() {
        for output in ["target/classes", "build/classes/java/main", "build/classes/kotlin/main"] {
            let cp = JavaClasspath {
                class_paths: vec!["/p/web/target/classes".into(), format!("/p/service/{output}"), "/m2/lib.jar".into()],
                module_paths: vec!["/p/api/target/classes".into()],
                ..Default::default()
            };
            let paths = [
                "/p/web/src/main/java/Main.java",
                "/p/web/src/test/java/MainTest.java",
                "/p/service/src/main/java/Service.java",
                "/p/service/src/test/java/ServiceTest.java",
                "/p/other/src/main/java/Other.java",
                "/p/web-other/src/main/java/Other.java",
                "/p/api/src/main/java/Api.java",
                "/p/web/src/testing/Real.java",
            ];
            for (test, expected) in [(false, 4), (true, 5)] {
                let scope = LaunchScope::new(Path::new("/p/web"), test, Some(&cp));
                assert_eq!(launch_compile_errors(&scope, paths.iter().map(|p| error_at(*p)).collect()).1, expected);
                assert!(scope.includes(Path::new("/p/service/src/main/java/Service.java")));
                assert!(!scope.includes(Path::new("/p/service/src/test/java/ServiceTest.java")));
            }
        }
    }

    #[test]
    fn debug_launch_ignores_mdep_reactor_packaging_errors() {
        let cp = JavaClasspath {
            class_paths: vec!["/p/app/target/classes".into(), "/p/library/target/classes".into()],
            ..Default::default()
        };
        let scope = LaunchScope::new(Path::new("/p/app"), false, Some(&cp));
        let diagnostic = |message: &str| lsp_types::Diagnostic {
            severity: Some(lsp_types::DiagnosticSeverity::ERROR),
            message: message.into(),
            range: lsp_types::Range::new(lsp_types::Position::new(299, 21), lsp_types::Position::new(299, 31)),
            ..Default::default()
        };
        // m2e's BuildProblemInfo: the CoreException message, then the execution key,
        // then the stack whose cause is the plugin's MDEP-187 / MDEP-98 text.
        let copy = "Failed to execute mojo org.apache.maven.plugins:maven-dependency-plugin:3.6.1:copy-dependencies {execution: copy-dependencies} (org.apache.maven.plugins:maven-dependency-plugin:3.6.1:copy-dependencies:copy-dependencies:package)\n\norg.eclipse.core.runtime.CoreException: Failed to execute mojo org.apache.maven.plugins:maven-dependency-plugin:3.6.1:copy-dependencies {execution: copy-dependencies}\n\t at org.eclipse.m2e.core.project.configurator.MojoExecutionBuildParticipant.build(MojoExecutionBuildParticipant.java:57)\nCaused by: org.apache.maven.plugin.MojoExecutionException:\nArtifact has not been packaged yet. When used on reactor artifact, copy should be executed after packaging: see MDEP-187.";
        let unpack = "Failed to execute mojo org.apache.maven.plugins:maven-dependency-plugin:3.6.1:unpack-dependencies {execution: unpack-dependencies}\nCaused by: org.apache.maven.plugin.MojoExecutionException: Artifact has not been packaged yet. When used on reactor artifact, unpack should be executed after packaging: see MDEP-98.";
        let other_mojo = "Failed to execute mojo org.apache.maven.plugins:maven-compiler-plugin:3.13.0:compile {execution: default-compile}";
        let (errors, count) = launch_compile_errors(
            &scope,
            vec![
                (PathBuf::from("/p/app/pom.xml"), diagnostic(copy)),
                (PathBuf::from("/p/app/pom.xml"), diagnostic(unpack)),
                (PathBuf::from("/p/app/src/main/java/App.java"), diagnostic("App cannot be resolved to a type")),
                (PathBuf::from("/p/app/pom.xml"), diagnostic(other_mojo)),
            ],
        );
        assert_eq!(count, 2);
        assert_eq!(&*errors[0].path, Path::new("/p/app/pom.xml"));
        assert_eq!(errors[0].message, other_mojo);
        assert_eq!(&*errors[1].path, Path::new("/p/app/src/main/java/App.java"));
        assert_eq!(errors[1].message, "App cannot be resolved to a type");
        let (_, only_packaging) =
            launch_compile_errors(&scope, vec![(PathBuf::from("/p/app/pom.xml"), diagnostic(copy))]);
        assert_eq!(only_packaging, 0);
    }

    #[test]
    fn unresolved_classpaths_retain_all_errors() {
        for cp in [
            None,
            Some(JavaClasspath::default()),
            Some(JavaClasspath { class_paths: vec!["/unknown/output".into()], ..Default::default() }),
            Some(JavaClasspath { class_paths: vec!["/m2/lib.jar".into()], ..Default::default() }),
            Some(JavaClasspath {
                class_paths: vec!["/p/web/target/classes".into(), "/unknown/output".into()],
                ..Default::default()
            }),
        ] {
            let scope = LaunchScope::new(Path::new("/p/web"), false, cp.as_ref());
            let diagnostics = ["/p/service/src/main/java/Service.java", "/p/other/src/test/java/Test.java"];
            assert_eq!(launch_compile_errors(&scope, diagnostics.into_iter().map(error_at).collect()).1, 2);
        }
    }

    #[test]
    fn launch_scope_normalizes_windows_drive_letters_and_separators() {
        let cp = JavaClasspath { class_paths: vec![r"C:\p\web\target\classes".into()], ..Default::default() };
        let scope = LaunchScope::new(Path::new(r"c:\p\web"), false, Some(&cp));
        assert!(scope.includes(Path::new("C:/p/web/src/main/java/Main.java")));
        assert!(!scope.includes(Path::new(r"C:\p\web\src\test\java\MainTest.java")));
        assert!(!scope.includes(Path::new("C:/p/web-other/src/main/java/Main.java")));
    }

    #[cfg(unix)]
    #[test]
    fn launch_scope_resolves_symlinks_and_project_reference_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let module = tmp.path().join("web");
        let dependency = tmp.path().join("service");
        std::fs::create_dir_all(module.join("src/main/java")).unwrap();
        std::fs::create_dir_all(&dependency).unwrap();
        std::fs::write(dependency.join(".project"), "").unwrap();
        let alias = tmp.path().join("alias");
        std::os::unix::fs::symlink(&module, &alias).unwrap();
        let cp = JavaClasspath {
            class_paths: vec![
                alias.join("target/classes").to_string_lossy().into_owned(),
                crate::uri::path_to_uri_string(&dependency),
            ],
            ..Default::default()
        };
        let scope = LaunchScope::new(&alias, false, Some(&cp));
        assert!(scope.includes(&ide_core::canonicalize(&module).unwrap().join("src/main/java/Deleted.java")));
        assert!(scope.includes(&dependency.join("src/main/java/Service.java")));
        assert!(!scope.includes(&dependency.join("src/test/java/ServiceTest.java")));
    }

    #[test]
    fn classpaths() {
        let v = json!({
            "projectRoot": "file:///p/demo",
            "classpaths": ["/p/demo/target/classes", "/m2/spring-core.jar"],
            "modulepaths": [],
        });
        let cp = parse_classpaths(&v);
        assert_eq!(cp.project_root, Some("/p/demo".into()));
        assert_eq!(cp.class_paths, ["/p/demo/target/classes", "/m2/spring-core.jar"]);
        assert!(cp.module_paths.is_empty());
        assert_eq!(parse_classpaths(&Value::Null), JavaClasspath::default());
        let java_style = parse_classpaths(&json!({ "projectRoot": "file:/p/my%20demo" }));
        assert_eq!(java_style.project_root, Some("/p/my demo".into()));
    }

    #[test]
    fn compiler_outputs_come_before_the_maven_folder_with_the_resources() {
        let outputs = HashMap::from([("/p/app/target/classes".to_owned(), "/ws/app/target/classes".to_owned())]);
        let mut paths = vec!["/p/app/target/classes".to_owned(), "/m2/a.jar".to_owned()];
        insert_compiler_outputs(&mut paths, &outputs);
        assert_eq!(paths, ["/ws/app/target/classes", "/p/app/target/classes", "/m2/a.jar"]);
    }

    #[test]
    fn missing_outputs_are_project_folders_that_no_longer_exist() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("demo");
        let kept = root.join("app/target/classes");
        std::fs::create_dir_all(&kept).unwrap();
        let deleted = root.join("core/target/classes");
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let cp = JavaClasspath {
            project_root: None,
            class_paths: vec![s(&kept), s(&deleted), s(&root.join("lib/absent.jar")), s(&dir.path().join("elsewhere"))],
            module_paths: vec![s(&root.join("api/target/classes"))],
        };
        assert_eq!(missing_outputs(&cp, &root), [deleted, root.join("api/target/classes")]);
    }

    #[test]
    fn main_class_project_names_the_project_jdtls_imported() {
        let item = |main: &str, project: &str| json!({ "mainClass": main, "projectName": project, "filePath": "/p/Main.java" });
        let found =
            json!([item("com.example.Demo", "com.example-corona"), item("com.example.Tool", "com.example-tools")]);
        assert_eq!(parse_main_class_project(&found, Some("com.example.Demo")).as_deref(), Some("com.example-corona"));
        // No main class to match (an attach) or an unknown one: only an unambiguous project.
        assert_eq!(parse_main_class_project(&found, None), None);
        assert_eq!(parse_main_class_project(&found, Some("com.example.Other")), None);
        let one = json!([item("a.Main", "com.example-corona"), item("a.Other", "com.example-corona")]);
        assert_eq!(parse_main_class_project(&one, None).as_deref(), Some("com.example-corona"));
        assert_eq!(parse_main_class_project(&json!([item("a.Main", "")]), None), None);
        assert_eq!(parse_main_class_project(&json!([]), None), None);
        assert_eq!(parse_main_class_project(&Value::Null, Some("a.Main")), None);
    }

    #[test]
    fn ports_settings_and_status() {
        assert_eq!(parse_debug_server(&json!(53122)), Some((53122, None)));
        assert_eq!(parse_debug_server(&json!("4711")), Some((4711, None)));
        assert_eq!(parse_debug_server(&json!(70000)), None);
        assert_eq!(parse_debug_server(&Value::Null), None);
        // java-debug 0.60.1+ asked for protocol version 2.
        assert_eq!(
            parse_debug_server(&json!({ "port": 53122, "authToken": "a1B2_c3", "host": "127.0.0.1" })),
            Some((53122, Some("a1B2_c3".to_owned())))
        );
        assert_eq!(parse_debug_server(&json!({ "port": 53122 })), None);
        assert_eq!(parse_debug_server(&json!({ "port": 53122, "authToken": "x\r\nContent-Length: 2" })), None);
        assert_eq!(java_debug_auth_preamble("a1B2_c3"), "JavaDebug-Auth: a1B2_c3\r\n\r\n");
        let s = json!({ "org.eclipse.jdt.ls.core.vm.location": "/jdk21" });
        assert_eq!(parse_vm_location(&s), Some(PathBuf::from("/jdk21")));
        assert_eq!(parse_vm_location(&json!({})), None);
        assert_eq!(JavaBuildStatus::from_code(1), JavaBuildStatus::Succeeded);
        assert_eq!(JavaBuildStatus::from_code(2), JavaBuildStatus::WithErrors);
        assert_eq!(JavaBuildStatus::from_code(0), JavaBuildStatus::Failed);
    }

    #[test]
    fn error_classification() {
        let e = IdeError::invalid("Given URI does not belong to any Java project.");
        assert!(not_imported(&e));
        assert!(not_imported(&IdeError::invalid(
            "Launch configuration 1793342372874 references non-existing project knowledge."
        )));
        assert!(missing_bundle(&IdeError::invalid("No delegateCommandHandler for vscode.java.startDebugSession")));
        assert!(!missing_bundle(&e));
    }

    #[test]
    fn configure_project_structure_sets_output_referenced_libraries_and_web_facets() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let lib_dir = root.join("lib");
        std::fs::create_dir_all(&lib_dir).unwrap();
        let jar_path = lib_dir.join("helper.jar");
        let src_path = lib_dir.join("helper-sources.jar");
        std::fs::write(&jar_path, b"").unwrap();
        std::fs::write(&src_path, b"").unwrap();

        let mut structure = ide_core::settings::ProjectStructureSettings {
            compiler_output: "out/production".into(),
            libraries: vec![ide_core::settings::ProjectLibrary {
                name: "helper".into(),
                classes: vec!["lib/helper.jar".into()],
                sources: vec!["lib/helper-sources.jar".into()],
                javadocs: vec![],
                scope: ide_core::settings::DependencyScope::Compile,
            }],
            facets: vec![ide_core::settings::FacetConfig {
                kind: "web".into(),
                module: ".".into(),
                descriptor: "src/main/webapp/WEB-INF/web.xml".into(),
                descriptor_version: String::new(),
                web_root: "src/main/webapp".into(),
            }],
            ..Default::default()
        };
        structure.modules.insert(
            "submod".into(),
            ide_core::settings::ModuleStructureSettings {
                compiler_output: "submod/classes".into(),
                ..Default::default()
            },
        );

        let mut cfg: ide_language::LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
        configure_project_structure(&mut cfg, root, root, &structure);

        let settings = cfg.settings.as_ref().unwrap();
        assert_eq!(settings.pointer("/java/project/outputPath").and_then(Value::as_str), Some("out/production"));
        let include = settings
            .pointer("/java/project/referencedLibraries/include")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>();
        assert!(include.iter().any(|p| p.ends_with("lib/helper.jar")));
        assert!(include.iter().any(|p| p.ends_with("src/main/webapp/WEB-INF/lib/**/*.jar")));
        let sources = settings.pointer("/java/project/referencedLibraries/sources").and_then(Value::as_object).unwrap();
        assert!(sources.values().any(|v| v.as_str().is_some_and(|s| s.ends_with("lib/helper-sources.jar"))));

        // Module-specific compiler output overrides project-wide compiler output.
        let mut sub_cfg: ide_language::LanguageServerConfig =
            toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
        configure_project_structure(&mut sub_cfg, root, &root.join("submod"), &structure);
        assert_eq!(
            sub_cfg.settings.as_ref().unwrap().pointer("/java/project/outputPath").and_then(Value::as_str),
            Some("classes")
        );
        let sub_settings = sub_cfg.settings.as_ref().unwrap();
        let libs = sub_settings.pointer("/java/project/referencedLibraries/include").unwrap().as_array().unwrap();
        assert!(libs.contains(&json!(root.join("lib/helper.jar").to_string_lossy().replace('\\', "/"))));
        assert!(!libs.iter().any(|v| v.as_str().is_some_and(|p| p.contains("WEB-INF"))));
    }

    #[test]
    fn project_libraries_preserve_existing_globs_exclusions_and_source_attachments() {
        let tmp = tempfile::tempdir().unwrap();
        let mut cfg: ide_language::LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
        cfg.settings = Some(json!({"java": {"project": {"referencedLibraries": {
            "include": ["vendor/**/*.jar"], "exclude": ["vendor/old.jar"],
            "sources": {"vendor/base.jar": "vendor/base-sources.jar"}
        }}}}));
        let structure = ide_core::settings::ProjectStructureSettings {
            libraries: vec![ide_core::settings::ProjectLibrary {
                classes: vec!["lib/new.jar".into()],
                sources: vec!["lib/new-sources.jar".into()],
                ..Default::default()
            }],
            ..Default::default()
        };
        configure_project_structure(&mut cfg, tmp.path(), tmp.path(), &structure);
        let libraries = cfg.settings.as_ref().unwrap().pointer("/java/project/referencedLibraries").unwrap();
        assert_eq!(libraries["include"][0], "vendor/**/*.jar");
        assert_eq!(libraries["exclude"], json!(["vendor/old.jar"]));
        assert_eq!(libraries["sources"]["vendor/base.jar"], "vendor/base-sources.jar");
        assert_eq!(libraries["sources"].as_object().unwrap().len(), 2);
    }

    #[test]
    fn absolute_output_inside_the_module_becomes_relative() {
        let tmp = tempfile::tempdir().unwrap();
        let mut cfg: ide_language::LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
        let mut structure = ide_core::settings::ProjectStructureSettings {
            compiler_output: tmp.path().join("out").to_string_lossy().into_owned(),
            ..Default::default()
        };
        configure_project_structure(&mut cfg, tmp.path(), tmp.path(), &structure);
        assert_eq!(cfg.settings.as_ref().unwrap().pointer("/java/project/outputPath"), Some(&json!("out")));
        structure.compiler_output = tmp.path().parent().unwrap().join("elsewhere").to_string_lossy().into_owned();
        configure_project_structure(&mut cfg, tmp.path(), tmp.path(), &structure);
        assert!(cfg.launch_error.as_deref().unwrap().contains("inside its module"));
    }

    #[test]
    fn directory_library_root_expands_to_recursive_jar_glob_for_jdtls() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let web_lib = root.join("WebRoot/WEB-INF/lib");
        std::fs::create_dir_all(&web_lib).unwrap();
        std::fs::write(web_lib.join("gson.jar"), b"").unwrap();

        let structure = ide_core::settings::ProjectStructureSettings {
            libraries: vec![ide_core::settings::ProjectLibrary {
                name: "lib".into(),
                classes: vec!["WebRoot/WEB-INF/lib".into()],
                sources: vec![],
                javadocs: vec![],
                scope: ide_core::settings::DependencyScope::Runtime,
            }],
            ..Default::default()
        };
        let mut cfg: ide_language::LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
        configure_project_structure(&mut cfg, root, root, &structure);

        let include = cfg
            .settings
            .as_ref()
            .unwrap()
            .pointer("/java/project/referencedLibraries/include")
            .and_then(Value::as_array)
            .unwrap();
        let expected = format!("{}/**/*.jar", web_lib.to_string_lossy().replace('\\', "/"));
        assert!(include.contains(&json!(expected)), "include={include:?}");
        // A class folder without jars stays a plain path.
        let classes = root.join("classes");
        std::fs::create_dir_all(&classes).unwrap();
        let structure = ide_core::settings::ProjectStructureSettings {
            libraries: vec![ide_core::settings::ProjectLibrary {
                name: "classes".into(),
                classes: vec!["classes".into()],
                ..Default::default()
            }],
            ..Default::default()
        };
        let mut cfg: ide_language::LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
        configure_project_structure(&mut cfg, root, root, &structure);
        let include = cfg.settings.as_ref().unwrap().pointer("/java/project/referencedLibraries/include").cloned();
        assert!(!format!("{include:?}").contains("classes/**"), "include={include:?}");
    }

    struct RefreshHold {
        entered: std::sync::atomic::AtomicBool,
        open: std::sync::atomic::AtomicBool,
    }

    impl RefreshHold {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                entered: std::sync::atomic::AtomicBool::new(false),
                open: std::sync::atomic::AtomicBool::new(false),
            })
        }

        fn hold(&self) {
            self.entered.store(true, std::sync::atomic::Ordering::SeqCst);
            let deadline = Instant::now() + Duration::from_secs(30);
            while !self.open.load(std::sync::atomic::Ordering::SeqCst) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(1));
            }
        }

        fn entered(&self) -> bool {
            self.entered.load(std::sync::atomic::Ordering::SeqCst)
        }

        fn open(&self) {
            self.open.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    struct RefreshRecorder {
        uris: std::sync::Mutex<Vec<String>>,
        hold_first: Option<Arc<RefreshHold>>,
        held: std::sync::atomic::AtomicBool,
    }

    impl ide_jsonrpc::Handler for RefreshRecorder {
        fn on_notification(&self, _: &str, _: Value) {}

        fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
            if method == "workspace/executeCommand" && params["command"] == "java.project.refreshDiagnostics" {
                if let Some(uri) = params["arguments"][0].as_str() {
                    self.uris.lock().unwrap().push(uri.to_owned());
                }
                if let Some(hold) = &self.hold_first
                    && !self.held.swap(true, std::sync::atomic::Ordering::SeqCst)
                {
                    hold.hold();
                }
            }
            Ok(Value::Null)
        }
    }

    struct RefreshHarness {
        _dir: tempfile::TempDir,
        mgr: Arc<crate::LspManager>,
        server: Arc<Server>,
        generation: u64,
        run: Running,
        recorder: Arc<RefreshRecorder>,
        _server_peer: ide_jsonrpc::Peer,
    }

    fn start_refresh_harness(hold_first: Option<Arc<RefreshHold>>) -> RefreshHarness {
        let dir = tempfile::tempdir().unwrap();
        let mgr = crate::LspManager::new(
            dir.path().to_owned(),
            Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
            Arc::new(|_: ide_core::IdeEvent| {}),
        );
        let cfg: ide_language::LanguageServerConfig = toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap();
        let server = Arc::new(Server::new(cfg, dir.path().to_owned(), LanguageId::new("java")));
        let recorder = Arc::new(RefreshRecorder {
            uris: std::sync::Mutex::new(Vec::new()),
            hold_first,
            held: std::sync::atomic::AtomicBool::new(false),
        });
        let (client_io, server_io) = tokio::io::duplex(1 << 16);
        let (sr, sw) = tokio::io::split(server_io);
        let server_peer = ide_jsonrpc::Peer::connect(sr, sw, recorder.clone());
        let (cr, cw) = tokio::io::split(client_io);
        let client = ide_jsonrpc::Peer::connect(cr, cw, Arc::new(ide_jsonrpc::NoopHandler));
        let generation = server.begin_start().unwrap();
        let run = Running {
            generation,
            peer: client,
            caps: Arc::new(parking_lot::RwLock::new(crate::caps::ServerCaps::parse(json!({})))),
            version: None,
            watchers: Default::default(),
            documents: Default::default(),
            opened_projects: Default::default(),
            workspace_projects: Default::default(),
            roslyn_projects_loaded: Default::default(),
        };
        assert!(server.mark_ready(generation, run.clone()));
        RefreshHarness { _dir: dir, mgr, server, generation, run, recorder, _server_peer: server_peer }
    }

    fn closed_java_error(path: PathBuf) -> (PathBuf, lsp::Diagnostic) {
        (
            path,
            lsp::Diagnostic {
                severity: Some(lsp::DiagnosticSeverity::ERROR),
                message: "stale".into(),
                ..Default::default()
            },
        )
    }

    async fn wait_until(mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready() {
            assert!(Instant::now() < deadline, "condition not reached in time");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[tokio::test]
    async fn closed_java_refresh_stops_when_the_generation_is_retired() {
        let hold = RefreshHold::new();
        let h = start_refresh_harness(Some(hold.clone()));
        for i in 0..3 {
            let (path, diag) = closed_java_error(h._dir.path().join(format!("Closed{i}.java")));
            h.server.set_diagnostics(path, vec![diag]);
        }
        let refresh = {
            let mgr = h.mgr.clone();
            let server = h.server.clone();
            let run = h.run.clone();
            let generation = h.generation;
            tokio::spawn(async move { mgr.refresh_java_diagnostics(&server, &run, generation, true).await })
        };
        wait_until(|| hold.entered()).await;
        let sink: ide_core::SharedSink = Arc::new(|_: ide_core::IdeEvent| {});
        h.server.on_closed(h.generation, &sink, None);
        hold.open();
        refresh.await.unwrap();
        assert_eq!(
            h.recorder.uris.lock().unwrap().len(),
            1,
            "a retired generation must not refresh the remaining closed files"
        );
    }

    #[tokio::test]
    async fn closed_java_refresh_takes_files_with_errors_first() {
        let h = start_refresh_harness(None);
        let (warned, mut warning) = closed_java_error(h._dir.path().join("A.java"));
        warning.severity = Some(lsp::DiagnosticSeverity::WARNING);
        h.server.set_diagnostics(warned.clone(), vec![warning]);
        for name in ["B.java", "C.java"] {
            let (path, diag) = closed_java_error(h._dir.path().join(name));
            h.server.set_diagnostics(path, vec![diag]);
        }
        h.mgr.refresh_java_diagnostics(&h.server, &h.run, h.generation, true).await;
        let refreshed = h.recorder.uris.lock().unwrap().clone();
        assert_eq!(refreshed.len(), 3, "{refreshed:?}");
        assert_eq!(refreshed[2], crate::uri::path_to_uri_string(&warned), "{refreshed:?}");
    }
}
