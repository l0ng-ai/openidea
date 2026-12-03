//! Change Signature for Python. rope (from the pylsp-rope environment) finds the function, its
//! overrides and calls and renames parameters; `python_signature.py` rewrites the parameter list
//! and the arguments. The language server adds the call sites rope can't resolve without types.
//! Nothing is written here: the answer is a workspace edit for the preview and undo.
use crate::Host;
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, DocId, FileEdit, IdeError, IdeResult, IpcPath, Pos, WorkspaceEdit};
use ide_lsp::types::{MethodSignature, ProblemSeverity, RefactoringProblem, ServerRefactored, SignatureParameter};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

const HELPER: &str = include_str!("python_signature.py");
const TIMEOUT: Duration = Duration::from_secs(180);
/// What the dialog sends back to accept the warnings of the first answer.
const CONFIRMATION: &str = "python-signature";

#[derive(Deserialize)]
struct Answer {
    ok: bool,
    error: Option<String>,
    result: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    name: String,
    params: Vec<Row>,
    #[serde(rename = "returnType")]
    return_type: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    name: String,
    default_value: String,
    original_index: i32,
    #[serde(rename = "type")]
    type_name: String,
}

#[derive(Deserialize)]
struct Changed {
    files: BTreeMap<PathBuf, String>,
    warnings: Vec<String>,
}

struct Context {
    root: PathBuf,
    file: PathBuf,
    pos: Pos,
    overlay: BTreeMap<PathBuf, String>,
}

fn context(host: &Host, window: &str, doc: DocId, pos: Pos) -> IdeResult<(std::sync::Arc<crate::Project>, Context)> {
    let project = host.project(window)?;
    project.require_trust()?;
    let snap = project.documents.snapshot(doc)?;
    if snap.language.as_str() != "python" {
        return Err(IdeError::invalid("Change Signature of a Python function needs a Python file"));
    }
    let mut overlay = BTreeMap::new();
    for id in project.documents.open_documents() {
        if let Ok(other) = project.documents.snapshot(id)
            && other.language.as_str() == "python"
            && (other.dirty || id == doc)
            && other.path.0.is_absolute()
        {
            overlay.insert(other.path.0.clone(), other.text);
        }
    }
    let file = snap.path.0.clone();
    Ok((project.clone(), Context { root: project.root.to_path_buf(), file, pos, overlay }))
}

/// Runs the helper with `request`; its answer is the `result`, a refusal is an invalid-input error.
async fn run(host: &Host, mut request: Value, cx: &Context, cancel: &CancellationToken) -> IdeResult<Value> {
    request["root"] = json!(cx.root);
    request["file"] = json!(cx.file);
    request["line"] = json!(cx.pos.line);
    request["col"] = json!(cx.pos.col);
    request["overlay"] = json!(cx.overlay);
    let tools = ide_tools::Tools::new(&host.local_data_dir);
    let mut command = tools.rope_command()?;
    command.arg("-c").arg(format!("import sys; exec(compile({HELPER:?}, 'python_signature.py', 'exec'))"));
    ide_core::process::prepare(&mut command);
    ide_core::process::own_group(&mut command);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut command = tokio::process::Command::from(command);
    command.kill_on_drop(true);
    let mut child = command.spawn().map_err(|e| IdeError::unavailable(format!("cannot start Python: {e}")))?;
    let pid = child.id();
    let mut stdin = child.stdin.take().expect("piped");
    let payload = request.to_string();
    tokio::spawn(async move {
        let _ = stdin.write_all(payload.as_bytes()).await;
    });
    let cancelled = async {
        cancel.cancelled().await;
        if let Some(pid) = pid {
            let _ = tokio::task::spawn_blocking(move || ide_core::process::kill_tree_of(pid)).await;
        }
    };
    let output = tokio::select! {
        output = tokio::time::timeout(TIMEOUT, child.wait_with_output()) => match output {
            Ok(output) => output.map_err(|e| IdeError::internal(e.to_string()))?,
            Err(_) => return Err(IdeError::unavailable("rope took too long to analyse the project")),
        },
        () = cancelled => return Err(IdeError::cancelled()),
    };
    let stderr = String::from_utf8_lossy(&output.stderr);
    let answer: Answer = match serde_json::from_slice(&output.stdout) {
        Ok(answer) => answer,
        Err(_) if stderr.contains("No module named 'rope'") => return Err(IdeError::missing_tool("pylsp")),
        Err(_) => {
            let last = stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no answer");
            return Err(IdeError::new(ErrorKind::Protocol, format!("rope failed: {last}")));
        }
    };
    match (answer.ok, answer.result) {
        (true, Some(result)) => Ok(result),
        _ => Err(IdeError::invalid(answer.error.unwrap_or_else(|| "rope refused the change".into()))),
    }
}

/// The signature of the Python function at `pos`, for the dialog: parameters are rows of the
/// parameter list in source order, `*args` / `**kwargs` / `*` / `/` among them.
pub async fn signature_info(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    cancel: CancellationToken,
) -> IdeResult<MethodSignature> {
    let (_, cx) = context(host, window, doc, pos)?;
    let info: Info = serde_json::from_value(run(host, json!({ "op": "info" }), &cx, &cancel).await?)
        .map_err(|e| IdeError::new(ErrorKind::Protocol, e.to_string()))?;
    Ok(MethodSignature {
        method_identifier: String::new(),
        modifier: String::new(),
        return_type: info.return_type,
        method_name: info.name,
        parameters: info
            .params
            .into_iter()
            .map(|r| SignatureParameter {
                type_name: r.type_name,
                name: r.name,
                default_value: r.default_value,
                original_index: r.original_index,
            })
            .collect(),
        exceptions: Vec::new(),
    })
}

/// Checks the new signature and computes the edit for the function, its overrides and its calls.
/// Warnings (calls that can't be updated, decorators) come back first, with a token that accepts them.
pub async fn change_signature(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    signature: MethodSignature,
    confirmation: Option<String>,
    cancel: CancellationToken,
) -> IdeResult<ServerRefactored> {
    let (project, cx) = context(host, window, doc, pos)?;
    // Calls a type-aware server resolves and rope can't (`def f(o: Base): o.run()`).
    let sites = match project.lsp.references_streaming(doc, pos, false, true, false, cancel.clone(), None).await {
        Ok(found) => found
            .locations
            .iter()
            .filter(|l| l.uri.is_none() && l.range.start.line == l.range.end.line)
            .map(|l| {
                json!({
                    "path": l.path.0, "line": l.range.start.line, "col": l.range.start.col,
                    "len": l.range.end.col - l.range.start.col,
                })
            })
            .collect(),
        Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
        Err(_) => Vec::<Value>::new(),
    };
    let rows: Vec<Value> = signature
        .parameters
        .iter()
        .map(|p| json!({ "name": p.name, "defaultValue": p.default_value, "originalIndex": p.original_index, "type": "" }))
        .collect();
    let request = json!({
        "op": "change",
        "sites": sites,
        "change": { "name": signature.method_name, "params": rows, "hierarchy": true },
    });
    let changed: Changed = serde_json::from_value(run(host, request, &cx, &cancel).await?)
        .map_err(|e| IdeError::new(ErrorKind::Protocol, e.to_string()))?;
    let problems: Vec<RefactoringProblem> = changed
        .warnings
        .iter()
        .map(|message| RefactoringProblem { severity: ProblemSeverity::Warning, message: message.clone() })
        .collect();
    if !problems.is_empty() && confirmation.as_deref() != Some(CONFIRMATION) {
        return Ok(ServerRefactored { problems, edit: None, confirmation: Some(CONFIRMATION.into()) });
    }
    let edit = to_edit(&project, changed.files)?;
    Ok(ServerRefactored { problems: Vec::new(), edit: Some(edit), confirmation: None })
}

/// The text of `path` as the editor has it: an open document, else the file on disk.
fn current_text(project: &crate::Project, path: &std::path::Path) -> IdeResult<String> {
    for id in project.documents.open_documents() {
        if let Ok(doc) = project.documents.snapshot(id)
            && doc.path.0 == path
        {
            return Ok(doc.text);
        }
    }
    Ok(std::fs::read_to_string(path)
        .map_err(|e| IdeError::new(ErrorKind::Io, format!("{}: {e}", path.display())))?
        .replace("\r\n", "\n"))
}

fn to_edit(project: &crate::Project, files: BTreeMap<PathBuf, String>) -> IdeResult<WorkspaceEdit> {
    let mut edit = WorkspaceEdit::default();
    for (path, after) in files {
        let before = current_text(project, &path)?;
        let edits = crate::formatter::diff_edits(&ide_text::Document::new(&before), &after);
        if !edits.is_empty() {
            edit.files.push(FileEdit::Edit { path: IpcPath(path), edits, version: None });
        }
    }
    Ok(edit)
}
