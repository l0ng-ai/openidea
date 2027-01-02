// Ported from JetBrains intellij-community plugins/mcp-server
// (mcpserver.toolsets/src/general/AnalysisToolset.kt, build_project), Apache-2.0.
//! `build_project`.

use super::output::{MAX_TEXT_LENGTH, TRUNCATED_MARKER, truncate_tail};
use crate::mcp::run::timeout;
use crate::mcp::tool::{Call, Output, Param, ParamType, Tool};
use ide_build::compile::{BuildEvent, BuildKind, BuildMessage, BuildResult};
use ide_core::Severity;
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

const DEFAULT_TIMEOUT_MS: usize = 60_000;
const MAX_PROBLEMS: usize = 300;
/// Console lines attached to a failure whose messages were not parsed.
const CONSOLE_LINES: usize = 200;

/// A JetBrains `ProjectProblem`: `kind` ERROR or WARNING, the compiler's code as `group`,
/// 1-based `line` / `column` (JetBrains reports them 0-based).
fn problem(call: &Call, m: &BuildMessage) -> Value {
    let mut v = json!({
        "message": m.text,
        "kind": if m.severity == Severity::Error { "ERROR" } else { "WARNING" },
    });
    if let Some(code) = &m.code {
        v["group"] = code.clone().into();
    }
    if let Some(path) = &m.path {
        v["file"] = call.display(path).into();
    }
    if let Some(range) = m.range {
        v["line"] = (range.start.line + 1).into();
        v["column"] = (range.start.col + 1).into();
    }
    v
}

/// What a build of the whole project builds: an attached project alone, not its window's too.
pub fn whole_project(call: &Call) -> Option<PathBuf> {
    call.is_attached().then(|| call.root().to_path_buf())
}

/// Runs the build of `target` (the whole project when `None`), its console into `console`.
/// Returns `None` when `deadline` passed first (the build is then stopped).
pub async fn build_once(
    call: &Call,
    kind: BuildKind,
    target: Option<PathBuf>,
    deadline: Instant,
    console: &Arc<Mutex<String>>,
) -> IdeResult<Option<BuildResult>> {
    let host = call.host();
    let request = crate::mcp::tool::request_id();
    let sink = console.clone();
    let channel = crate::ops::Channel::new(move |e: BuildEvent| match e {
        BuildEvent::Output { text, .. } => sink.lock().push_str(&text),
        BuildEvent::Step { command, .. } => sink.lock().push_str(&format!("$ {command}\n")),
        _ => {}
    });
    // One call may build several targets: none clears what another reported.
    let clear = target.is_none().then(Vec::new);
    let build =
        crate::ops::build::run_menu_build(&host, call.window(), kind, target, None, false, request, clear, channel);
    tokio::pin!(build);
    let remaining = deadline.saturating_duration_since(Instant::now());
    tokio::select! {
        r = &mut build => r.map(Some),
        _ = tokio::time::sleep(remaining) => {
            host.cancel_request(request);
            let _ = build.await;
            Ok(None)
        }
        _ = call.cancel.cancelled() => {
            host.cancel_request(request);
            let _ = build.await;
            Err(IdeError::cancelled())
        }
    }
}

pub fn build_project() -> Tool {
    Tool::new(
        "build_project",
        "Triggers building of the project or specified files, waits for completion, and returns build errors.
For fast per-file diagnostics after edits without a confirmation prompt, prefer `check_files`; use `build_project`
when you need a full module or project compilation and detailed compiler errors and warnings.
In OpenIDEA the project's build system builds it (Maven, Gradle, Cargo, Go, TypeScript or Unreal Engine); with `filesToRebuild`, the \
modules containing those files. Asks the user first for every call. Problems have the project-relative \
`file` and 1-based `line` / `column`; at most 300 problems are listed, and `isSuccess` is false whenever one of them \
is an ERROR. On timeout (0 times out at once) the build is stopped.",
        |call| async move {
            let files: Vec<String> =
                call.str_list("filesToRebuild")?.into_iter().filter(|f| !f.trim().is_empty()).collect();
            let rebuild = call.flag("rebuild", false)? && files.is_empty();
            let kind = if rebuild { BuildKind::Rebuild } else { BuildKind::Build };
            let limit = timeout(&call, DEFAULT_TIMEOUT_MS)?;
            let mut targets: Vec<Option<PathBuf>> = Vec::new();
            let mut dirs: Vec<PathBuf> = Vec::new();
            for f in &files {
                let path = call.resolve_inside(f)?;
                if !path.exists() {
                    return Err(IdeError::not_found(format!("File not found: {f}")));
                }
                let dir = if path.is_dir() { path.clone() } else { path.parent().unwrap_or(&path).to_path_buf() };
                if !dirs.contains(&dir) {
                    dirs.push(dir);
                    targets.push(Some(path));
                }
            }
            if targets.is_empty() {
                targets.push(whole_project(&call));
            }
            let subject = if rebuild { "Rebuild project" } else { "Build project" };
            let named = targets.iter().flatten().filter(|_| !files.is_empty());
            let detail = named.map(|p| call.display(p)).collect::<Vec<_>>().join(", ");
            call.confirm(subject, (!detail.is_empty()).then(|| format!("modules of {detail}"))).await?;

            if limit.is_zero() {
                // JetBrains' `withTimeoutOrNull(0)`: nothing is built.
                return Output::json(json!({ "isSuccess": false, "problems": [], "timedOut": true }));
            }
            let console = Arc::new(Mutex::new(String::new()));
            let deadline = Instant::now() + limit;
            let mut results: Vec<BuildResult> = Vec::new();
            let mut timed_out = false;
            for target in targets {
                match build_once(&call, kind, target, deadline, &console).await? {
                    Some(r) => {
                        let failed = !r.success;
                        results.push(r);
                        if failed {
                            break;
                        }
                    }
                    None => {
                        timed_out = true;
                        break;
                    }
                }
            }
            let messages: Vec<&BuildMessage> = results
                .iter()
                .flat_map(|r| r.messages.iter())
                .filter(|m| matches!(m.severity, Severity::Error | Severity::Warning))
                .collect();
            let mut problems: Vec<Value> = messages.iter().take(MAX_PROBLEMS).map(|m| problem(&call, m)).collect();
            let has_errors = messages.iter().any(|m| m.severity == Severity::Error);
            let failed = results.iter().any(|r| !r.success);
            if failed && !has_errors {
                let tail = truncate_tail(
                    console.lock().trim_end(),
                    CONSOLE_LINES,
                    MAX_TEXT_LENGTH,
                    TRUNCATED_MARKER,
                );
                problems.push(json!({
                    "message": "Build reported errors, but detailed error messages were not captured through build events.",
                    "kind": "ERROR",
                    "description": tail,
                }));
            }
            let mut result = Map::new();
            result.insert("isSuccess".into(), is_success(timed_out, &results).into());
            result.insert("problems".into(), problems.into());
            if let Some(changes) = results.iter().find_map(|r| r.engine_changes.as_ref()) {
                // Only the user allows these, in the IDE.
                result.insert("engineChanges".into(), serde_json::to_value(changes).unwrap_or_default());
            }
            if timed_out {
                result.insert("timedOut".into(), true.into());
            }
            Output::json(Value::Object(result))
        },
    )
    .write()
    .param(Param::optional(
        "rebuild",
        ParamType::Boolean,
        "Whether to perform full rebuild the project. Defaults to false. Effective only when `filesToRebuild` is not \
specified.",
    ))
    .param(Param::optional(
        "filesToRebuild",
        ParamType::StringList,
        "If specified, only compile files with the specified paths. Paths are relative to the project root.",
    ))
    .param(Param::optional("timeout", ParamType::Integer, "Timeout in milliseconds"))
}

/// JetBrains' `isSuccess`: finished in time, every build succeeded and no ERROR was reported
/// (a build tool may exit 0 after printing errors).
fn is_success(timed_out: bool, results: &[BuildResult]) -> bool {
    !timed_out && results.iter().all(|r| r.success && r.messages.iter().all(|m| m.severity != Severity::Error))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(success: bool, severities: &[Severity]) -> BuildResult {
        BuildResult {
            system: ide_build::compile::BuildSystem::Cargo,
            title: "build".into(),
            success,
            errors: 0,
            warnings: 0,
            duration_ms: 0.0,
            output_dirs: Vec::new(),
            engine_changes: None,
            messages: severities
                .iter()
                .map(|s| BuildMessage { severity: *s, text: "m".into(), path: None, range: None, code: None })
                .collect(),
        }
    }

    #[test]
    fn an_error_problem_fails_the_build() {
        assert!(is_success(false, &[result(true, &[Severity::Warning])]));
        assert!(!is_success(false, &[result(true, &[Severity::Warning, Severity::Error])]));
        assert!(!is_success(false, &[result(false, &[])]));
        assert!(!is_success(true, &[result(true, &[])]));
    }

    #[test]
    fn description_prefers_check_files_over_mandatory_post_edit_builds() {
        let description = build_project().metadata.description;
        assert!(description.contains("check_files"), "{description}");
        assert!(!description.contains("You have to use this tool after performing edits"), "{description}");
    }
}
