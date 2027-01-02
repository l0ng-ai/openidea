use crate::{Host, Project};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// The argument that names the project a call is for; the server routes the call by it.
pub(crate) const PROJECT_PATH: &str = "projectPath";

/// The schema of [`PROJECT_PATH`], which every tool takes.
pub(crate) fn project_path() -> Value {
    json!({ "type": "string", "description": "Any directory inside a project that is open in a window or served in the background. Defaults to the connection's project (`?project=`) or the only one open in a window." })
}

pub struct Call {
    pub client: String,
    pub caller_session: Option<ide_agent::McpCallerSession>,
    pub tool: String,
    pub host: Arc<Host>,
    /// The project of the window (or background key) the call runs in.
    pub project: Arc<Project>,
    /// The project the call names: `project`'s root, or the root of one attached to it, which has
    /// no [`Project`] of its own.
    pub root: PathBuf,
    pub window: String,
    pub args: Value,
    pub cancel: CancellationToken,
    pub confirm_wait_ms: Arc<AtomicU64>,
}

impl Call {
    pub(crate) fn record_confirm_wait(&self, elapsed: Duration) {
        let ms = u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX);
        self.confirm_wait_ms.fetch_add(ms, Ordering::Relaxed);
    }

    pub fn opt_str(&self, name: &str) -> IdeResult<Option<String>> {
        self.args
            .get(name)
            .filter(|v| !v.is_null())
            .map(|v| v.as_str().map(str::to_owned).ok_or_else(|| IdeError::invalid(format!("{name} must be a string"))))
            .transpose()
    }
    pub fn str_map(&self, name: &str) -> IdeResult<Vec<(String, String)>> {
        self.args
            .get(name)
            .and_then(Value::as_object)
            .ok_or_else(|| IdeError::invalid(format!("{name} must be an object")))?
            .iter()
            .map(|(k, v)| {
                v.as_str()
                    .map(|v| (k.clone(), v.to_owned()))
                    .ok_or_else(|| IdeError::invalid(format!("{name} must contain strings")))
            })
            .collect()
    }
    pub fn resolve_inside(&self, path: &str) -> IdeResult<PathBuf> {
        resolve_inside(self.root(), path).or_else(|e| {
            // An absolute path may name a trusted attached project, wherever it is.
            let absolute = path.starts_with("file://") || Path::new(path).is_absolute();
            let attached = if absolute { self.trusted_attachments() } else { Vec::new() };
            attached.iter().find_map(|root| resolve_inside(root, path).ok()).ok_or(e)
        })
    }
    pub async fn resolve_writable(&self, path: &str) -> IdeResult<PathBuf> {
        let path = self.resolve_inside(path)?;
        self.check_writable(&path).await?;
        Ok(path)
    }
    pub async fn check_writable(&self, path: &Path) -> IdeResult<()> {
        self.require_trust()?;
        self.ensure_writable_place(path)
    }
    /// `path` is inside the project or another trusted project of its workspace.
    pub fn ensure_writable_place(&self, path: &Path) -> IdeResult<()> {
        ensure_inside(self.root(), path).or_else(|e| {
            if self.trusted_attachments().iter().any(|root| ensure_inside(root, path).is_ok()) {
                Ok(())
            } else {
                Err(e)
            }
        })
    }
    /// The other projects of the workspace that the user trusts (each is trusted on its own).
    fn trusted_attachments(&self) -> Vec<PathBuf> {
        trusted_neighbours(&self.host.trust, &self.project.root, self.root())
    }
    /// Whether the call names a project attached to the one whose window it runs in.
    pub fn is_attached(&self) -> bool {
        self.root != self.project.root
    }
    /// Whether the user trusts the project the call names, and the one whose window it runs in.
    pub fn is_trusted(&self) -> bool {
        trusted_in(&self.host.trust, &self.project, self.root())
    }
    pub fn require_trust(&self) -> IdeResult<()> {
        if self.is_trusted() { Ok(()) } else { Err(IdeError::unavailable(crate::project::RESTRICTED_MODE)) }
    }
    /// The roots besides [`Self::root`] whose files the call may name, none without trust.
    pub fn content_roots(&self) -> Vec<PathBuf> {
        if !self.is_trusted() {
            return Vec::new();
        }
        let mut roots = self.project.content_roots();
        if self.is_attached() {
            roots.push(self.project.root.clone());
        }
        roots
    }
    pub async fn ask(&self, request: ide_core::event::McpUiRequest) -> IdeResult<()> {
        self.host.mcp_requests.ask(self, request).await
    }
    /// A window request that answers with a value, e.g. the debug session it started.
    pub async fn ask_value(&self, request: ide_core::event::McpUiRequest) -> IdeResult<Option<String>> {
        self.host.mcp_requests.ask_value(self, request).await
    }
    /// Whether the project has a window to show what the tool starts (not one loaded for MCP alone).
    pub fn has_window(&self) -> bool {
        self.host.mcp_requests.window_ready(&self.window)
    }
    /// Asks the user before a tool changes the project or starts a process, unless brave mode
    /// is on — read from the IDE's own settings only, which a project's settings can't set.
    pub async fn confirm(&self, subject: &str, detail: Option<String>) -> IdeResult<()> {
        if self.host.global_settings.effective().mcp_server.run_without_confirmation {
            return self.require_trust();
        }
        self.confirm_always(subject, detail).await
    }
    /// Always asks the user in an open trusted project window, even when brave mode
    /// (`mcpServer.runWithoutConfirmation`) is enabled. Used for persistent schedule mutations
    /// and unattended-automation actions so prompt injection cannot silently install schedules.
    pub async fn confirm_always(&self, subject: &str, detail: Option<String>) -> IdeResult<()> {
        self.require_trust()?;
        self.ask(ide_core::event::McpUiRequest::Confirm {
            client: self.client.clone(),
            tool: self.tool.clone(),
            subject: subject.into(),
            project: ide_core::ipc_path::to_ipc(self.root()),
            detail,
            background: !Host::is_project_window(&self.window),
        })
        .await?;
        self.require_trust()
    }
    /// Refuses a tool that works through the project's window (its editors, Problems view, Run
    /// tool window or breakpoints) when the project is served in the background without one.
    pub fn needs_window(&self) -> IdeResult<()> {
        if Host::is_project_window(&self.window) {
            return Ok(());
        }
        let (tool, root) = (&self.tool, self.root().display());
        Err(IdeError::unavailable(format!(
            "{tool} needs the project open in a window: {root} is served in the background. \
             Ask the user to open it in OpenIDEA."
        )))
    }
    pub fn host(&self) -> Arc<Host> {
        self.host.clone()
    }
    pub fn project(&self) -> &Arc<Project> {
        &self.project
    }
    /// The root of the project the call names: the base of its paths.
    pub fn root(&self) -> &Path {
        &self.root
    }
    /// The root of the window's project, which its runs, reports and settings go by.
    pub fn window_root(&self) -> &Path {
        &self.project.root
    }
    pub fn window(&self) -> &str {
        &self.window
    }
    pub fn str(&self, name: &str) -> IdeResult<String> {
        self.args
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| IdeError::invalid(format!("missing or invalid argument `{name}`")))
    }
    pub fn opt_i64(&self, name: &str) -> IdeResult<Option<i64>> {
        self.args
            .get(name)
            .map(|v| v.as_i64().ok_or_else(|| IdeError::invalid(format!("{name} must be an integer"))))
            .transpose()
    }
    pub fn opt_bool(&self, name: &str) -> IdeResult<Option<bool>> {
        self.args
            .get(name)
            .map(|v| v.as_bool().ok_or_else(|| IdeError::invalid(format!("{name} must be a boolean"))))
            .transpose()
    }
    pub fn flag(&self, name: &str, default: bool) -> IdeResult<bool> {
        Ok(self.opt_bool(name)?.unwrap_or(default))
    }
    pub fn str_list(&self, name: &str) -> IdeResult<Vec<String>> {
        match self.args.get(name) {
            None => Ok(Vec::new()),
            Some(Value::Array(values)) => values
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| IdeError::invalid(format!("{name} must contain strings")))
                })
                .collect(),
            _ => Err(IdeError::invalid(format!("{name} must be an array"))),
        }
    }
    pub fn display(&self, path: &Path) -> String {
        shown(self.root(), path)
    }
    pub async fn resolve_readable(&self, path: &str) -> IdeResult<PathBuf> {
        let root = self.root().to_path_buf();
        let mut roots = self.content_roots();
        if self.is_trusted() {
            roots.extend(self.host.mcp_reports.libraries(&self.host.windows_for_root(self.window_root())));
            roots.extend(
                self.project
                    .settings
                    .effective()
                    .project_structure
                    .libraries
                    .iter()
                    .flat_map(|l| l.sources.iter().chain(&l.classes).chain(&l.javadocs))
                    .map(|p| self.window_root().join(p)),
            );
        }
        let path = path.to_owned();
        self.host
            .blocking(move || {
                let path = if path.starts_with("file://") {
                    ide_lsp::uri_to_path(&path).ok_or_else(|| IdeError::invalid("invalid file URL"))?
                } else {
                    PathBuf::from(path)
                };
                let path = if path.is_absolute() { path } else { root.join(path) };
                let (local, entry) =
                    ide_vfs::split_archive_path(&path).map_or((path.clone(), None), |(p, e)| (p, Some(e)));
                let real = if let Ok(real) = ide_core::canonicalize(&local) {
                    real
                } else {
                    let parent =
                        local.ancestors().find(|p| p.exists()).ok_or_else(|| IdeError::not_found("path not found"))?;
                    normalize(
                        &ide_core::canonicalize(parent)?
                            .join(local.strip_prefix(parent).map_err(|e| IdeError::invalid(e.to_string()))?),
                    )
                };
                if !std::iter::once(root).chain(roots).any(|r| {
                    let r = ide_vfs::split_archive_path(&r).map_or(r.clone(), |(archive, _)| archive);
                    ide_core::canonicalize(r).is_ok_and(|r| real.starts_with(r))
                }) {
                    return Err(IdeError::invalid(
                        "path is outside the project's content roots: ask the user before reading anything else outside the project",
                    ));
                }
                Ok(entry.map_or_else(|| real.clone(), |entry| PathBuf::from(format!("{}!/{entry}", real.display()))))
            })
            .await
    }
}

pub struct Output(pub String);
impl Output {
    pub fn text(text: impl Into<String>) -> Self {
        Self(text.into())
    }
    pub fn json(value: impl Serialize) -> IdeResult<Self> {
        serde_json::to_string(&value).map(Self).map_err(|e| IdeError::internal(e.to_string()))
    }
}

#[derive(Clone, Copy)]
pub enum ParamType {
    String,
    Integer,
    Boolean,
    StringList,
    StringMap,
}
pub struct Param {
    name: &'static str,
    kind: ParamType,
    description: &'static str,
    required: bool,
}
impl Param {
    pub fn required(name: &'static str, kind: ParamType, description: &'static str) -> Self {
        Self { name, kind, description, required: true }
    }
    pub fn optional(name: &'static str, kind: ParamType, description: &'static str) -> Self {
        Self { name, kind, description, required: false }
    }
}

type Handler = Arc<dyn Fn(Call) -> futures::future::BoxFuture<'static, IdeResult<Output>> + Send + Sync>;
pub struct Tool {
    pub metadata: ide_mcp::Tool,
    pub handler: Handler,
}
impl Tool {
    pub fn new<F, Fut>(name: &str, description: &str, handler: F) -> Self
    where
        F: Fn(Call) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = IdeResult<Output>> + Send + 'static,
    {
        Self {
            metadata: ide_mcp::Tool {
                name: name.into(),
                description: description.into(),
                read_only: true,
                destructive: false,
                output_schema: None,
                input_schema: json!({ "type": "object", "properties": { PROJECT_PATH: project_path() }, "required": [] }),
            },
            handler: Arc::new(move |call| Box::pin(handler(call))),
        }
    }
    pub fn write(mut self) -> Self {
        self.metadata.read_only = false;
        self
    }
    pub fn destructive(mut self) -> Self {
        self.metadata.destructive = true;
        self
    }
    pub fn param(mut self, param: Param) -> Self {
        let mut schema = match param.kind {
            ParamType::String => json!({"type":"string"}),
            ParamType::Integer => json!({"type":"integer"}),
            ParamType::Boolean => json!({"type":"boolean"}),
            ParamType::StringMap => json!({"type":"object","additionalProperties":{"type":"string"}}),
            ParamType::StringList => json!({"type":"array","items":{"type":"string"}}),
        };
        schema["description"] = param.description.into();
        self.metadata.input_schema["properties"][param.name] = schema;
        if param.required {
            self.metadata.input_schema["required"].as_array_mut().unwrap().push(param.name.into());
        }
        self
    }
    pub fn schema_param(mut self, name: &'static str, required: bool, schema: Value) -> Self {
        self.metadata.input_schema["properties"][name] = schema;
        if required {
            self.metadata.input_schema["required"].as_array_mut().unwrap().push(name.into());
        }
        self
    }
    pub fn output(mut self, schema: Value) -> Self {
        self.metadata.output_schema = Some(schema);
        self
    }
}

pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            p => out.push(p.as_os_str()),
        }
    }
    out
}

/// `path` as the tools give it: relative to `root` with `/`, absolute (with `/`) outside it.
pub(crate) fn shown(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

pub fn request_id() -> ide_core::RequestId {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0x8000_0000);
    ide_core::RequestId(NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}

/// Resolve existing ancestors too, so symlinks cannot escape the project.
pub fn resolve_inside(root: &Path, raw: &str) -> IdeResult<PathBuf> {
    let path = if raw.starts_with("file://") {
        ide_lsp::uri_to_path(raw).ok_or_else(|| IdeError::invalid("invalid file URL"))?
    } else {
        PathBuf::from(raw)
    };
    let path = if path.is_absolute() { path } else { root.join(path) };
    if ide_core::real_path::names_git_dir(&path) {
        return Err(IdeError::invalid("VCS metadata cannot be changed"));
    }
    let path = normalize(&path);
    let ancestor =
        path.ancestors().find(|p| p.exists()).ok_or_else(|| IdeError::invalid("path has no existing parent"))?;
    let mut real = ide_core::canonicalize(ancestor)?;
    let suffix = path.strip_prefix(ancestor).map_err(|e| IdeError::invalid(e.to_string()))?;
    if !suffix.as_os_str().is_empty() {
        real.push(suffix);
    }
    let root = ide_core::canonicalize(root)?;
    if !real.starts_with(&root) {
        return Err(IdeError::invalid(
            "path is outside the project: these tools change files inside it only; ask the user before touching anything outside it",
        ));
    }
    if ide_core::real_path::reaches_git_dir(&root, &real) {
        return Err(IdeError::invalid("VCS metadata cannot be changed"));
    }
    Ok(real)
}
pub fn ensure_inside(root: &Path, path: &Path) -> IdeResult<()> {
    resolve_inside(root, &path.to_string_lossy()).map(|_| ())
}

/// The projects attached to the one at `root` that the user trusts (each is trusted on its own).
pub(crate) fn trusted_attachments(trust: &crate::trust::TrustStore, root: &Path) -> Vec<PathBuf> {
    attached_projects(root).into_iter().filter(|p| trust.trusted(p).unwrap_or(false)).collect()
}

/// The trusted projects of the workspace of the project at `main` besides the one at `root`:
/// those attached to `main`, and `main` itself when `root` is one of them.
pub(crate) fn trusted_neighbours(trust: &crate::trust::TrustStore, main: &Path, root: &Path) -> Vec<PathBuf> {
    let mut roots = trusted_attachments(trust, main);
    // The folder of a workspace that only groups projects is none itself.
    let project = |w: ide_workspace::workspace::Workspace| !w.is_container(main);
    if root != main
        && trust.trusted(main).unwrap_or(false)
        && ide_workspace::workspace::Workspace::load(main).ok().flatten().is_none_or(project)
    {
        roots.insert(0, main.to_path_buf());
    }
    roots.retain(|r| r != root);
    roots
}

/// Whether the project at `root` is trusted in the window of `project`: `project` itself, or one
/// attached to it, which needs its own trust as well.
pub(crate) fn trusted_in(trust: &crate::trust::TrustStore, project: &Project, root: &Path) -> bool {
    project.is_trusted() && (project.root == root || trust.trusted(root).unwrap_or(false))
}

/// The projects attached to the one at `root` (its workspace members), `root` itself left out.
pub(crate) fn attached_projects(root: &Path) -> Vec<PathBuf> {
    ide_workspace::workspace::Workspace::load(root)
        .ok()
        .flatten()
        .map(|w| w.projects.into_iter().filter(|p| p != root).collect())
        .unwrap_or_default()
}
