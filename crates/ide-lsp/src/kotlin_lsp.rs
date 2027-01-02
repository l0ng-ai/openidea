//! kotlin-lsp's built-in debug adapter: `start_debug_server` once the server has imported
//! the project (breakpoints set before that are "verified" but never hit).

use crate::LspManager;
use crate::server::Server;
use ide_core::event::ServerStatus;
use ide_core::{CancellationToken, LanguageId};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// fwcd uses one classpath per process. Keep each Android module's test
/// dependencies out of its production files and out of sibling modules.
pub const ANDROID_SOURCE_SET: &str = "OPENIDEA_ANDROID_SOURCE_SET";

pub(crate) fn android_source_set(server: &str, project: &Path, file: &Path) -> Option<String> {
    if !cfg!(unix) || server != "kotlin-language-server" {
        return None;
    }
    let src = file
        .ancestors()
        .take_while(|p| p.starts_with(project))
        .find(|p| p.ends_with("src") && p.join("main/AndroidManifest.xml").is_file())?;
    let name = file.strip_prefix(src).ok()?.iter().next()?.to_str()?;
    let scope = ["androidTest", "test"]
        .into_iter()
        .find(|prefix| {
            name.strip_prefix(prefix).is_some_and(|suffix| suffix.is_empty() || suffix.starts_with(char::is_uppercase))
        })
        .unwrap_or("main");
    Some(src.join(scope).to_str()?.to_owned())
}

/// The server's name in `languages/kotlin.toml`.
pub const KOTLIN_LSP: &str = "kotlin-lsp";
/// A cold start imports the Gradle model before answering `initialize`.
const READY_TIMEOUT: Duration = Duration::from_secs(240);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(120);

/// The last `intellij/workspaceImportState` of the current instance.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ImportState {
    pub finished: bool,
    /// Workspace folders whose import did not succeed.
    pub failed: Vec<PathBuf>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct KotlinDebugServer {
    /// Local TCP port of the DAP server.
    pub port: u16,
    /// Root of the kotlin-lsp instance that serves it.
    pub root: PathBuf,
}

/// Why kotlin-lsp cannot debug the module, for the fallback notice.
#[derive(Clone, Debug, PartialEq)]
pub enum KotlinDebugUnavailable {
    /// No `kotlin-lsp` among the module's servers (disabled in settings, another server chosen).
    NotConfigured,
    NotInstalled,
    /// The status message, else the status.
    NotStarted(String),
    /// The import did not finish in time, or the wait was cancelled.
    StillImporting,
    ImportFailed,
    /// Its debug server refuses every session.
    Unsupported,
    Failed(String),
}

/// Records `intellij/workspaceImportState` from instance `generation`. Completion is this
/// notification, not "no `$/progress` left": kotlin-lsp reports "Indexing" every few seconds.
pub(crate) fn record_import_state(server: &Server, generation: u64, params: &Value) {
    let failed = params["folders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|folder| folder["status"] != "SUCCESS")
        .filter_map(|folder| folder["folderUri"].as_str().and_then(crate::uri::uri_to_path))
        .collect();
    server.set_import_state(generation, ImportState { finished: params["phase"] == "FINISHED", failed });
}

const MAVEN_MISSING: &str = "Maven could not be started: set Maven home path in Settings › Build, Execution, Deployment › Maven, \
     or install Maven on PATH.";

/// Why the running import fails, picked from the build tool's output as it streams by.
#[derive(Default)]
pub(crate) struct ImportCause {
    line: Option<String>,
    /// `line` names the dependency or build file at fault: later lines don't replace it.
    specific: bool,
    /// The previous line was Gradle's `* What went wrong:`.
    gradle_heading: bool,
}

impl ImportCause {
    /// Reads one `intellij/importLog` notification; `started` begins another import.
    pub(crate) fn read(&mut self, params: &Value) {
        if params["started"] == true {
            *self = Self::default();
        }
        for line in params["message"].as_str().unwrap_or_default().lines() {
            self.read_line(line.trim());
        }
    }

    fn read_line(&mut self, line: &str) {
        if std::mem::take(&mut self.gradle_heading) {
            return self.keep(line, true);
        }
        // Neither on `PATH` nor chosen in the settings: the server's message is only the command line.
        if line.contains("Cannot run program \"mvn") {
            return self.keep(MAVEN_MISSING, true);
        }
        if line == "* What went wrong:" {
            self.gradle_heading = true;
            return;
        }
        let mut text = line;
        let mut fatal = false;
        while let Some((rest, is_fatal)) = [("[ERROR]", false), ("[FATAL]", true)]
            .into_iter()
            .find_map(|(tag, is_fatal)| text.strip_prefix(tag).map(|rest| (rest.trim(), is_fatal)))
        {
            (text, fatal) = (rest, fatal || is_fatal);
        }
        // A line ending in ":" only introduces the ones after it.
        if text.len() < line.len() && !text.ends_with(':') {
            self.keep(text, fatal || text.starts_with("Could not "));
        }
    }

    fn keep(&mut self, text: &str, specific: bool) {
        if !text.is_empty() && (self.line.is_none() || specific && !self.specific) {
            (self.line, self.specific) = (Some(text.to_owned()), specific);
        }
    }
}

/// The notification for a finished import with failed folders: without the project model
/// kotlin-lsp answers every request about libraries and other files with nothing.
pub(crate) fn import_failure(params: &Value, cause: &ImportCause) -> Option<String> {
    if params["phase"] != "FINISHED" {
        return None;
    }
    let failed = params["folders"].as_array()?.iter().find(|folder| folder["status"] == "FAILED")?;
    let cause = cause.line.as_deref().or_else(|| failed["message"].as_str()).unwrap_or_default();
    let folder = failed["folderUri"].as_str().and_then(crate::uri::uri_to_path).unwrap_or_default();
    Some(format!(
        "Completion and navigation in Kotlin files need the build of {} to be imported. {cause}\nFix the problem, then restart kotlin-lsp.",
        folder.display()
    ))
}

/// The Gradle step an `intellij/importLog` line names (`> Task :app:compileKotlin`,
/// `> Configure project :app`), shown as the import task's message.
pub(crate) fn import_step(line: &str) -> Option<&str> {
    let line = line.trim();
    (line.starts_with("> Task :") || line.starts_with("> Configure project ")).then_some(line)
}

/// The warning for an `intellij/importLog` line saying the Gradle daemon ran out of heap
/// (it then spends minutes in GC and the import never finishes). Gradle's own message
/// spans several lines: `The Daemon will expire after the build after running out of JVM
/// heap space.` … `The currently configured max heap space is '4 GiB' and …`; the second
/// one names the heap, so it is the one recognized.
pub(crate) fn gradle_out_of_memory(line: &str) -> Option<String> {
    let heap = line.split_once("currently configured max heap space is '").and_then(|(_, rest)| rest.split_once('\''));
    let oom =
        heap.is_some() || line.contains("java.lang.OutOfMemoryError") || line.contains("GC overhead limit exceeded");
    if !oom {
        return None;
    }
    let configured = heap.map(|(heap, _)| format!(" (configured max heap: {heap})")).unwrap_or_default();
    Some(format!(
        "The Gradle daemon importing the project ran out of memory{configured}, so the import may never finish. Raise -Xmx in org.gradle.jvmargs in gradle.properties, stop the Gradle daemon and restart kotlin-lsp."
    ))
}

fn importing(server: &Server) -> bool {
    server.progress.lock().values().any(|p| p.title.contains("Importing"))
}

impl LspManager {
    /// Starts kotlin-lsp's debug server for `path` (a module directory or source file) once
    /// the project is imported, starting kotlin-lsp if needed. `import_wait` bounds the wait
    /// for the import after the server is up; cancelling `cancel` ends it as
    /// [`KotlinDebugUnavailable::StillImporting`].
    pub async fn kotlin_debug_server(
        &self,
        path: &Path,
        import_wait: Duration,
        cancel: &CancellationToken,
    ) -> Result<KotlinDebugServer, KotlinDebugUnavailable> {
        let server = self
            .servers_for(&LanguageId::new("kotlin"), path)
            .into_iter()
            .find(|s| s.name == KOTLIN_LSP)
            .ok_or(KotlinDebugUnavailable::NotConfigured)?;
        self.ensure_started(&server);
        let ready = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(KotlinDebugUnavailable::StillImporting),
            ready = server.wait_ready(READY_TIMEOUT) => ready,
        };
        if ready.is_none() {
            let status = server.status();
            return Err(match status {
                ServerStatus::Missing => KotlinDebugUnavailable::NotInstalled,
                ServerStatus::Misconfigured | ServerStatus::Crashed => {
                    KotlinDebugUnavailable::NotStarted(server.status_message().unwrap_or_else(|| format!("{status:?}")))
                }
                _ => KotlinDebugUnavailable::NotStarted(format!("{status:?}")),
            });
        }
        tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(KotlinDebugUnavailable::StillImporting),
            imported = tokio::time::timeout(import_wait, wait_for_import(&server, path)) => {
                imported.unwrap_or(Err(KotlinDebugUnavailable::StillImporting))?
            }
        }
        // The instance that finished importing, also when it replaced the one waited for.
        let Some(run) = server.running() else {
            return Err(KotlinDebugUnavailable::NotStarted(format!("{:?}", server.status())));
        };
        let params =
            json!({ "command": "start_debug_server", "arguments": [crate::uri::path_to_uri_string(&server.root)] });
        let request = run.peer.request::<Value, Value>("workspace/executeCommand", params, Some(cancel.clone()));
        let port = match tokio::time::timeout(COMMAND_TIMEOUT, request).await {
            Ok(Ok(port)) => port,
            Ok(Err(e)) => return Err(KotlinDebugUnavailable::Failed(e.to_string())),
            Err(_) => {
                return Err(KotlinDebugUnavailable::Failed(format!(
                    "start_debug_server timed out after {} s",
                    COMMAND_TIMEOUT.as_secs()
                )));
            }
        };
        match port.as_u64().and_then(|p| u16::try_from(p).ok()).filter(|p| *p != 0) {
            Some(port) => Ok(KotlinDebugServer { port, root: server.root.clone() }),
            None => Err(KotlinDebugUnavailable::Failed(format!("unexpected debug server port: {port}"))),
        }
    }
}

/// Waits until the current instance reports its import finished and its "Importing" task
/// ended, which arrive in either order.
async fn wait_for_import(server: &Server, path: &Path) -> Result<(), KotlinDebugUnavailable> {
    let mut state = server.import_state.subscribe();
    loop {
        // Created before the check so a progress end in between still wakes us.
        let progress_ended = server.phase_notified();
        let current = state.borrow_and_update().clone();
        if let Some(current) = current
            && current.finished
            && !importing(server)
        {
            if current.failed.iter().any(|dir| canonical(path).starts_with(canonical(dir))) {
                return Err(KotlinDebugUnavailable::ImportFailed);
            }
            return Ok(());
        }
        tokio::select! {
            _ = state.changed() => {}
            () = progress_ended => {}
        }
    }
}

/// `path` with its deepest existing ancestor resolved, so a symlinked root (or `/tmp` vs
/// `/private/tmp` on macOS) and the folder URIs kotlin-lsp reports name one directory alike.
fn canonical(path: &Path) -> PathBuf {
    for ancestor in path.ancestors() {
        if let Ok(real) = ide_core::canonicalize(ancestor) {
            let rest = path.strip_prefix(ancestor).unwrap_or(Path::new(""));
            return if rest.as_os_str().is_empty() { real } else { real.join(rest) };
        }
    }
    path.to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{IdeEvent, SharedSink};
    use std::sync::Arc;

    #[test]
    fn import_output_lines_that_name_a_gradle_step() {
        assert_eq!(import_step("> Task :app:compileKotlin\n"), Some("> Task :app:compileKotlin"));
        assert_eq!(import_step("> Configure project :lib"), Some("> Configure project :lib"));
        for line in ["", "BUILD SUCCESSFUL in 3s", "> Task", "w: Some warning > Task :x", "> Transform x"] {
            assert_eq!(import_step(line), None, "{line:?}");
        }
    }

    fn failure(lines: &[&str]) -> String {
        let mut cause = ImportCause::default();
        cause.read(&json!({ "message": "[ERROR] from the import before" }));
        cause.read(&json!({ "message": "Importing with Maven: /p", "started": true }));
        for line in lines {
            cause.read(&json!({ "message": line, "started": false }));
        }
        let folder = json!({ "folderUri": "file:///p/", "status": "FAILED", "message": "Failed to import project" });
        import_failure(&json!({ "phase": "FINISHED", "folders": [folder] }), &cause).unwrap()
    }

    #[test]
    fn an_import_failure_names_its_cause() {
        for (lines, cause) in [
            (
                &[
                    "[INFO] Building untitled 1.0-SNAPSHOT",
                    "[ERROR] Failed to execute goal on project untitled: Could not resolve dependencies",
                    "[ERROR] dependency: org.jetbrains.kotlin:kotlin-stdlib:jar:9 (compile)",
                    "[ERROR] \tCould not find artifact org.jetbrains.kotlin:kotlin-stdlib:jar:9 in central",
                    "[ERROR] \tCould not find artifact org.jetbrains.kotlin:kotlin-test:jar:9 in central",
                    "[ERROR] -> [Help 1]",
                ][..],
                "Could not find artifact org.jetbrains.kotlin:kotlin-stdlib:jar:9 in central",
            ),
            (
                &[
                    "[ERROR] [ERROR] Some problems were encountered while processing the POMs:",
                    "[FATAL] Non-parseable POM /p/pom.xml: expected START_TAG",
                    "[ERROR] The build could not read 1 project -> [Help 1]",
                ],
                "Non-parseable POM /p/pom.xml: expected START_TAG",
            ),
            (&["[ERROR] No plugin found for prefix 'x'", "[ERROR] later"], "No plugin found for prefix 'x'"),
            (
                &["FAILURE: Build failed with an exception.", "* What went wrong:", "Plugin [id: 'x'] was not found"],
                "Plugin [id: 'x'] was not found",
            ),
            (&["[INFO] BUILD SUCCESS"], "Failed to import project"),
            (
                &["Failed to install the Maven import plugin: Cannot execute [mvn, install:install-file] in /p: \
                   Cannot run program \"mvn\" (in directory \"/p\"): Exec failed, error: 2 (No such file or directory)"],
                MAVEN_MISSING,
            ),
        ] {
            let body = failure(lines);
            assert!(body.contains(&format!("imported. {cause}\n")), "{body}");
        }
    }

    #[test]
    fn only_a_finished_import_with_a_failed_folder_is_a_failure() {
        let cause = ImportCause::default();
        for (phase, status) in [("IN_PROGRESS", "FAILED"), ("FINISHED", "SUCCESS")] {
            let state = json!({ "phase": phase, "folders": [{ "folderUri": "file:///p/", "status": status }] });
            assert_eq!(import_failure(&state, &cause), None, "{phase} {status}");
        }
        assert_eq!(import_failure(&json!({ "phase": "FINISHED", "folders": [] }), &cause), None);
    }

    #[test]
    fn gradle_out_of_memory_lines() {
        let heap = "The currently configured max heap space is '4 GiB' and the configured max metaspace is '384 MiB'.";
        assert!(gradle_out_of_memory(heap).unwrap().contains("(configured max heap: 4 GiB)"));
        let oom =
            gradle_out_of_memory("Exception in thread \"x\" java.lang.OutOfMemoryError: Java heap space").unwrap();
        assert!(!oom.contains("configured max heap") && oom.contains("org.gradle.jvmargs"), "{oom}");
        assert!(gradle_out_of_memory("java.lang.OutOfMemoryError: GC overhead limit exceeded").is_some());
        // An unterminated quote names no heap, but is not Gradle's message either.
        assert_eq!(gradle_out_of_memory("currently configured max heap space is '4 GiB"), None);
        for line in [
            "",
            "The Daemon will expire after the build after running out of JVM heap space.",
            "These settings can be adjusted by setting 'org.gradle.jvmargs' in 'gradle.properties'.",
            "> Task :app:compileKotlin",
        ] {
            assert_eq!(gradle_out_of_memory(line), None, "{line:?}");
        }
    }

    #[test]
    fn an_instance_that_was_replaced_does_not_record_its_import() {
        let cfg = toml::from_str("name = \"kotlin-lsp\"\ncommand = \"kotlin-lsp\"").unwrap();
        let server = Server::new(cfg, PathBuf::from("/p"), LanguageId::new("kotlin"));
        let finished = json!({ "phase": "FINISHED", "folders": [
            { "folderUri": "file:///p/", "status": "SUCCESS" },
            { "folderUri": "file:///p/lib/", "status": "FAILED" },
        ]});
        let old = server.begin_start().unwrap();
        record_import_state(&server, old, &json!({ "phase": "IN_PROGRESS", "folders": [] }));
        assert_eq!(*server.import_state.borrow(), Some(ImportState { finished: false, failed: vec![] }));
        record_import_state(&server, old, &finished);
        let done = Some(ImportState { finished: true, failed: vec![PathBuf::from("/p/lib")] });
        assert_eq!(*server.import_state.borrow(), done);

        let sink: SharedSink = Arc::new(|_: IdeEvent| {});
        server.begin_stop(&sink, false);
        let new = server.begin_start().unwrap();
        assert_eq!(*server.import_state.borrow(), None);
        // The dying instance's FINISHED arrives after the restart.
        record_import_state(&server, old, &finished);
        assert_eq!(*server.import_state.borrow(), None);
        record_import_state(&server, new, &finished);
        assert_eq!(*server.import_state.borrow(), done);
    }
}
