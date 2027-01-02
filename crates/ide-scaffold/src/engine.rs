//! Creating a project: requirements, the generator's zip / commands / files in a staging
//! directory next to the target, then one rename. A failed or cancelled run leaves nothing.

use crate::catalog::{def_entry, plugin_policy};
use crate::model::{
    ArgDef, CreateRequest, Cwd, Def, Field, Provider, RequireDef, Requirement, ScaffoldEvent, StepDef, Values,
};
use crate::providers;
use crate::template::{matches, render};
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_tools::archive::{ArchiveKind, extract};
use ide_tools::{Http, InstallEvent, parse_version, run_quiet, run_streamed};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

pub type Emit<'a> = &'a dyn Fn(ScaffoldEvent);

/// Text of this crate the UI shows (translated there), besides the definitions'.
#[cfg(test)]
pub(crate) const SHOWN: &[&str] = &[
    "Downloading the project",
    "Extracting",
    "Writing files",
    "Creating Git repository",
    "Enter a project name",
    "The name contains characters a folder name cannot have",
    "Language:",
    "Type:",
    "Packaging:",
    "Configuration:",
    "Dependencies:",
    "Extensions:",
    "Application type:",
    "Build system:",
    "Test framework:",
    "Features:",
];

fn unknown(id: &str) -> IdeError {
    IdeError::new(ErrorKind::NotFound, format!("Unknown project generator `{id}`"))
}

fn search_path() -> OsString {
    ide_core::process::host_var_os("PATH").unwrap_or_default()
}

/// Where a generator's programs are found, and what they run with.
pub(crate) struct Toolchain {
    search: OsString,
    goroot: Option<PathBuf>,
}

impl Toolchain {
    /// The host `PATH`. A generator that needs `go` gets the GOROOT chosen in Settings first on
    /// it and as `GOROOT`, as Run and gopls do, while that GOROOT still holds a `go`.
    fn new(def: &Def, values: &Values, goroot: Option<&Path>) -> Self {
        let search = search_path();
        let needs_go = needs(def, values, "go");
        let usable = |g: &&Path| ide_core::tool_path::find_command("go", g.join("bin").as_os_str(), g).is_some();
        match goroot.filter(|_| needs_go).filter(usable) {
            Some(goroot) => Toolchain {
                search: std::env::join_paths(std::iter::once(goroot.join("bin")).chain(std::env::split_paths(&search)))
                    .unwrap_or(search),
                goroot: Some(goroot.to_path_buf()),
            },
            None => Toolchain { search, goroot: None },
        }
    }

    fn command(&self, program: &Path) -> Command {
        let mut cmd = Command::new(program);
        cmd.env("PATH", &self.search);
        if let Some(goroot) = &self.goroot {
            cmd.env("GOROOT", goroot);
        }
        cmd
    }
}

/// `values` plus every field's rendered default it lacks, `name` included.
fn with_defaults(def: &Def, name: &str, values: &Values) -> Values {
    let mut out = values.clone();
    out.entry("name".into()).or_insert_with(|| name.to_owned());
    if let Some(platform) = def.platforms.first() {
        out.entry("platform".into()).or_insert_with(|| platform.clone());
    }
    for f in &def.fields {
        if !out.contains_key(&f.id) {
            let v = render(&f.default, &out);
            out.insert(f.id.clone(), v);
        }
    }
    out
}

/// The project folder's name: the generator's `directory` template (the solution name of a
/// .NET project with a solution), or the project name.
fn project_folder(def: &Def, name: &str, values: &Values) -> String {
    def.directory
        .as_deref()
        .map(|t| render(t, values).trim().to_owned())
        .filter(|folder| !folder.is_empty())
        .unwrap_or_else(|| name.to_owned())
}

/// The fields a project service or remote-fields adds to the form; empty for other generators.
pub fn options(id: &str, values: &Values, cancel: &CancellationToken) -> IdeResult<Vec<Field>> {
    let (owner, def) = def_entry(id).ok_or_else(|| unknown(id))?;
    let mut out = match &def.service {
        Some(service) => providers::fields(service.provider, values, cancel)?,
        None => Vec::new(),
    };
    if !def.remote_fields.is_empty() {
        out.extend(providers::remote_fields(&def.remote_fields, owner.as_deref(), cancel)?);
    }
    Ok(out)
}

/// `a` ≥ `b`, comparing the numeric parts of dotted versions.
pub(crate) fn version_at_least(a: &str, b: &str) -> bool {
    let parts = |s: &str| -> Vec<u64> {
        s.split(['.', '-', '+'])
            .map_while(|p| p.chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok())
            .collect()
    };
    let (a, b) = (parts(a), parts(b));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    true
}

fn resolve_executable(program: &str, tools: &Toolchain, owner: Option<&str>) -> Result<PathBuf, String> {
    if let Some(plugin_id) = owner {
        let policy =
            plugin_policy().ok_or_else(|| format!("`process:{program}` is not authorized for plugin `{plugin_id}`"))?;
        return policy.resolve_program(plugin_id, program);
    }
    ide_core::process::find_executable(program, &tools.search).ok_or_else(|| format!("`{program}` is not installed"))
}

fn check_requirement(
    r: &RequireDef,
    values: &Values,
    tools: &Toolchain,
    owner: Option<&str>,
) -> (Requirement, Option<String>) {
    let program = render(&r.program, values);
    let min = r.min.clone();
    let resolved = resolve_executable(&program, tools, owner);
    let (found_path, denied) = match resolved {
        Ok(path) => (Some(path), None),
        Err(reason) if owner.is_some() => (None, Some(reason)),
        Err(_) => (None, None),
    };
    let found = found_path.as_ref().and_then(|path| {
        if r.version_args.is_empty() {
            return Some(String::new());
        }
        let mut cmd = tools.command(path);
        cmd.args(&r.version_args);
        let (ok, out) = run_quiet(cmd, std::time::Duration::from_secs(20))?;
        // A failing version command (`dotnet` without an SDK) reports no version.
        Some(if ok { parse_version(&out).unwrap_or_default() } else { String::new() })
    });
    let satisfied = match (&found, &min) {
        (None, _) => false,
        (Some(_), None) => true,
        (Some(v), Some(min)) => !v.is_empty() && version_at_least(v, min),
    };
    let hint = denied.clone().unwrap_or_else(|| r.hint.clone());
    (Requirement { program, min, found: found.filter(|v| !v.is_empty()), satisfied, hint }, denied)
}

fn needs(def: &Def, values: &Values, program: &str) -> bool {
    def.requires.iter().any(|r| matches(&r.when, values) && render(&r.program, values) == program)
}

/// Whether generator `id` runs `program` for `values`.
pub fn needs_program(id: &str, values: &Values, program: &str) -> bool {
    def_entry(id).is_some_and(|(_, def)| needs(&def, &with_defaults(&def, "app", values), program))
}

/// The programs `id` needs for `values`, and whether this machine has them.
pub fn requirements(id: &str, values: &Values, goroot: Option<&Path>) -> IdeResult<Vec<Requirement>> {
    let (owner, def) = def_entry(id).ok_or_else(|| unknown(id))?;
    let values = with_defaults(&def, "app", values);
    let tools = Toolchain::new(&def, &values, goroot);
    let mut out: Vec<Requirement> = Vec::new();
    for r in def.requires.iter().filter(|r| matches(&r.when, &values)) {
        let (req, _) = check_requirement(r, &values, &tools, owner.as_deref());
        if !out.iter().any(|o| o.program == req.program) {
            out.push(req);
        }
    }
    Ok(out)
}

/// Why `name` cannot name the project folder.
pub fn name_error(name: &str) -> Option<&'static str> {
    let n = name.trim();
    if n.is_empty() {
        Some("Enter a project name")
    } else if n.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|']) || n == "." || n == ".." || n.starts_with('.')
    {
        Some("The name contains characters a folder name cannot have")
    } else {
        None
    }
}

/// Whether `dir` cannot take a new project: something other than an empty folder is there.
pub fn target_taken(dir: &Path) -> bool {
    dir.exists() && std::fs::read_dir(dir).map(|mut d| d.next().is_some()).unwrap_or(true)
}

/// The first of `base`, `base1`, `base2`, … that names nothing in `location` yet.
pub fn free_name(location: &Path, base: &str) -> String {
    let base = base.trim();
    std::iter::once(base.to_owned())
        .chain((1..10_000).map(|i| format!("{base}{i}")))
        .find(|n| !location.join(n).exists())
        .unwrap_or_else(|| base.to_owned())
}

fn line_sink<'a>(emit: Emit<'a>) -> impl Fn(InstallEvent) + 'a {
    move |e| match e {
        InstallEvent::Line { text } => emit(ScaffoldEvent::Line { text: strip_ansi(&text) }),
        InstallEvent::Progress { message, .. } if !message.is_empty() => emit(ScaffoldEvent::Line { text: message }),
        InstallEvent::Progress { .. } => {}
    }
}

/// `s` without terminal escape sequences (colours, cursor movement).
pub(crate) fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            if c != '\r' && (c == '\t' || !c.is_control()) {
                out.push(c);
            }
            continue;
        }
        match chars.next() {
            // CSI: parameters, then one final byte in `@`..`~`.
            Some('[') => {
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            // OSC: up to BEL or ESC `\`.
            Some(']') => {
                while let Some(c) = chars.next() {
                    if c == '\u{7}' {
                        break;
                    }
                    if c == '\u{1b}' {
                        chars.next();
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// The program and arguments of `step`: its `program`, or the `package` run through the
/// package manager chosen in the `pm` field.
pub(crate) fn argv(step: &StepDef, values: &Values) -> Vec<String> {
    let mut args = Vec::new();
    for arg in &step.args {
        match arg {
            ArgDef::Options { options } => providers::merge_args(&mut args, providers::template_args(values, options)),
            _ => args.extend(arg.applied(values).into_iter().map(|a| render(a, values)).filter(|a| !a.is_empty())),
        }
    }
    let Some(package) = &step.package else {
        return std::iter::once(render(&step.program, values)).chain(args).collect();
    };
    let package = render(package, values);
    let pm = values.get("pm").map(String::as_str).unwrap_or("npm");
    let runner: Vec<String> = match pm {
        "pnpm" => vec!["pnpm".into(), "dlx".into()],
        "bun" => vec!["bunx".into()],
        // `yarn dlx` exists only in Yarn 2+; npx is installed alongside every Node.js.
        _ => vec!["npx".into(), "--yes".into()],
    };
    runner.into_iter().chain(std::iter::once(package)).chain(args).collect()
}

fn run_step(
    step: &StepDef,
    values: &Values,
    project: &Path,
    tools: &Toolchain,
    owner: Option<&str>,
    cancel: &CancellationToken,
    emit: Emit,
) -> IdeResult<()> {
    let argv = argv(step, values);
    emit(ScaffoldEvent::Step { text: step.label.clone() });
    let program = match resolve_executable(&argv[0], tools, owner) {
        Ok(path) => path,
        Err(reason) if owner.is_some() => {
            if step.optional {
                emit(ScaffoldEvent::Line { text: format!("{reason}; skipped") });
                return Ok(());
            }
            return Err(IdeError::new(ErrorKind::PermissionDenied, reason));
        }
        Err(_) => {
            if step.optional {
                emit(ScaffoldEvent::Line { text: format!("`{}` is not installed; skipped", argv[0]) });
                return Ok(());
            }
            return Err(IdeError::unavailable(format!("`{}` is not installed", argv[0])));
        }
    };
    let cwd = match step.cwd {
        Cwd::Project => project.to_path_buf(),
        Cwd::Parent => project.parent().unwrap_or(project).to_path_buf(),
    };
    let mut cmd = tools.command(&program);
    cmd.args(&argv[1..]).current_dir(cwd);
    // Official CLIs take their defaults instead of asking when they see a CI run.
    cmd.env("CI", "1").env("NO_COLOR", "1").env("FORCE_COLOR", "0").env("npm_config_yes", "true");
    for (key, value) in &step.env {
        let value = render(value, values);
        if !value.is_empty() {
            cmd.env(key, value);
        }
    }
    let sink = line_sink(emit);
    let result = run_streamed(cmd, cancel, &sink);
    if result.is_ok()
        && let Some(created) = &step.creates
        && let Some(parent) = project.parent()
    {
        let created = parent.join(render(created, values));
        if created != project && created.is_dir() && !project.exists() {
            std::fs::rename(created, project)?;
        }
    }
    match result {
        Ok(_) => Ok(()),
        Err(_) if cancel.is_cancelled() => Err(IdeError::cancelled()),
        Err(e) if step.optional => {
            emit(ScaffoldEvent::Line { text: e.message.clone() });
            Ok(())
        }
        Err(e) => Err(e),
    }
}

/// Moves the only directory of `dir` (a zip's top folder) up into `dir`.
fn hoist_single_dir(dir: &Path) -> IdeResult<()> {
    let entries: Vec<_> = std::fs::read_dir(dir)?.filter_map(Result::ok).collect();
    let [only] = entries.as_slice() else { return Ok(()) };
    if !only.file_type()?.is_dir() {
        return Ok(());
    }
    let inner = only.path();
    for entry in std::fs::read_dir(&inner)? {
        let entry = entry?;
        std::fs::rename(entry.path(), dir.join(entry.file_name()))?;
    }
    std::fs::remove_dir(inner)?;
    Ok(())
}

fn write_files(def: &Def, values: &Values, project: &Path) -> IdeResult<()> {
    for file in def.files.iter().filter(|f| f.applies(values)) {
        let rel = render(&file.path, values);
        if !crate::catalog::is_safe_rel_path(&rel) {
            return Err(IdeError::internal(format!("generator file outside the project: {rel}")));
        }
        let path = project.join(&rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, render(&file.content, values))?;
        if file.executable {
            ide_tools::archive::make_executable(&path)?;
        }
    }
    Ok(())
}

fn render_table(table: &toml::Table, values: &Values) -> toml::Table {
    let mut out = toml::Table::new();
    for (key, value) in table {
        match value {
            toml::Value::String(s) => {
                let s = render(s, values);
                if !s.is_empty() {
                    out.insert(key.clone(), toml::Value::String(s));
                }
            }
            toml::Value::Table(t) => {
                let t = render_table(t, values);
                if !t.is_empty() {
                    out.insert(key.clone(), toml::Value::Table(t));
                }
            }
            other => {
                out.insert(key.clone(), other.clone());
            }
        }
    }
    out
}

fn write_settings(def: &Def, values: &Values, project: &Path) -> IdeResult<()> {
    let Some(settings) = &def.settings else { return Ok(()) };
    let table = render_table(settings, values);
    if table.is_empty() {
        return Ok(());
    }
    let dir = project.join(".openidea");
    std::fs::create_dir_all(&dir)?;
    let text = toml::to_string(&table).map_err(|e| IdeError::internal(e.to_string()))?;
    std::fs::write(dir.join("settings.toml"), text)?;
    Ok(())
}

fn download_service(
    def: &Def,
    values: &Values,
    staging: &Path,
    project: &Path,
    cancel: &CancellationToken,
    emit: Emit,
) -> IdeResult<()> {
    let Some(service) =
        def.service.as_ref().filter(|s| !matches!(s.provider, Provider::DotnetNew | Provider::MavenArchetype))
    else {
        return Ok(());
    };
    let url = providers::download_url(service.provider, values);
    emit(ScaffoldEvent::Step { text: "Downloading the project".into() });
    emit(ScaffoldEvent::Line { text: url.clone() });
    let zip = staging.join("project.zip");
    let sink = line_sink(emit);
    providers::for_server(Http::new(&search_path())?, &url).download(&url, &zip, None, cancel, &sink)?;
    emit(ScaffoldEvent::Step { text: "Extracting".into() });
    extract(&zip, ArchiveKind::Zip, project, "", cancel)?;
    let _ = std::fs::remove_file(&zip);
    let mut sidecar = zip.into_os_string();
    sidecar.push(".url");
    let _ = std::fs::remove_file(sidecar);
    hoist_single_dir(project)?;
    for wrapper in ["mvnw", "gradlew"] {
        let path = project.join(wrapper);
        if path.is_file() {
            ide_tools::archive::make_executable(&path)?;
        }
    }
    Ok(())
}

/// Creates the project `req` describes and returns its directory.
pub fn create(
    req: &CreateRequest,
    goroot: Option<&Path>,
    cancel: &CancellationToken,
    emit: Emit,
) -> IdeResult<PathBuf> {
    let (owner, def) = def_entry(&req.generator).ok_or_else(|| unknown(&req.generator))?;
    create_with_owner(&def, owner.as_deref(), req, goroot, cancel, emit, false)
}

/// Like [`create`], but not even an empty folder may be there.
pub fn create_new(
    req: &CreateRequest,
    goroot: Option<&Path>,
    cancel: &CancellationToken,
    emit: Emit,
) -> IdeResult<PathBuf> {
    let (owner, def) = def_entry(&req.generator).ok_or_else(|| unknown(&req.generator))?;
    create_with_owner(&def, owner.as_deref(), req, goroot, cancel, emit, true)
}

#[cfg(test)]
pub(crate) fn create_with(
    def: &Def,
    req: &CreateRequest,
    goroot: Option<&Path>,
    cancel: &CancellationToken,
    emit: Emit,
) -> IdeResult<PathBuf> {
    create_with_owner(def, None, req, goroot, cancel, emit, false)
}

pub(crate) fn create_with_owner(
    def: &Def,
    owner: Option<&str>,
    req: &CreateRequest,
    goroot: Option<&Path>,
    cancel: &CancellationToken,
    emit: Emit,
    new_only: bool,
) -> IdeResult<PathBuf> {
    let name = req.name.trim();
    if let Some(e) = name_error(name) {
        return Err(IdeError::invalid(e));
    }
    let mut values = with_defaults(def, name, &req.values);
    if def.service.as_ref().is_some_and(|s| s.provider == Provider::DotnetNew) {
        providers::without_default_options(&mut values, cancel);
    }
    if let Some(platform) = values.get("platform")
        && !def.platforms.is_empty()
        && !def.platforms.contains(platform)
    {
        return Err(IdeError::invalid(format!("`{}` has no {platform} template", def.id)));
    }
    let folder = project_folder(def, name, &values);
    if let Some(e) = name_error(&folder) {
        return Err(IdeError::invalid(e));
    }
    let location = req.location.to_path_buf();
    if !location.is_dir() {
        std::fs::create_dir_all(&location)?;
    }
    let target = location.join(&folder);
    if new_only && target.try_exists()? {
        return Err(IdeError::invalid(format!("{} already exists", target.display())));
    }
    if target_taken(&target) {
        return Err(IdeError::invalid(format!("{} already exists and is not empty", target.display())));
    }

    let tools = Toolchain::new(def, &values, goroot);
    let mut missing = def
        .requires
        .iter()
        .filter(|r| matches(&r.when, &values))
        .map(|r| check_requirement(r, &values, &tools, owner))
        .filter(|(r, _)| !r.satisfied);
    if let Some((r, denied)) = missing.next() {
        if let Some(reason) = denied {
            return Err(IdeError::new(ErrorKind::PermissionDenied, reason));
        }
        let need = r.min.as_ref().map(|m| format!(" {m} or later")).unwrap_or_default();
        return Err(IdeError::unavailable(format!("`{}`{need} is required to create this project", r.program)));
    }

    let staging = tempfile::Builder::new().prefix(".openidea-new-").tempdir_in(&location)?;
    let project = staging.path().join(&folder);

    download_service(def, &values, staging.path(), &project, cancel, emit)?;
    let creates_dir = def.steps.iter().any(|s| s.cwd == Cwd::Parent && s.applies(&values));
    if !creates_dir {
        std::fs::create_dir_all(&project)?;
    }
    for step in def.steps.iter().filter(|s| s.applies(&values)) {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if step.cwd == Cwd::Project {
            std::fs::create_dir_all(&project)?;
        }
        run_step(step, &values, &project, &tools, owner, cancel, emit)?;
    }
    if !project.is_dir() {
        return Err(IdeError::internal(format!("the generator did not create {}", project.display())));
    }
    if def.files.iter().any(|f| f.applies(&values)) {
        emit(ScaffoldEvent::Step { text: "Writing files".into() });
    }
    write_files(def, &values, &project)?;
    write_settings(def, &values, &project)?;
    for step in def.after.iter().filter(|s| s.applies(&values)) {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        run_step(step, &values, &project, &tools, owner, cancel, emit)?;
    }
    let git_dir = project.join(".git");
    if !(req.git && def.git) && git_dir.is_dir() {
        // Some CLIs always create a repository.
        std::fs::remove_dir_all(&git_dir)?;
    } else if req.git && def.git && !git_dir.exists() {
        emit(ScaffoldEvent::Step { text: "Creating Git repository".into() });
        if let Err(e) = ide_vcs::init(&project) {
            emit(ScaffoldEvent::Line { text: e.message.clone() });
        }
    }
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if target.exists() {
        std::fs::remove_dir(&target)?;
    }
    std::fs::rename(&project, &target)?;
    recreate_uv_environment(&target, &values, &tools, owner, cancel, emit);
    Ok(target)
}

/// A virtual environment holds absolute paths (its scripts, the link to the project's own package),
/// so one uv made in the staging folder is made again where the project ended up; the packages come
/// from uv's cache. A failure is only shown: the project itself is complete.
fn recreate_uv_environment(
    project: &Path,
    values: &Values,
    tools: &Toolchain,
    owner: Option<&str>,
    cancel: &CancellationToken,
    emit: Emit,
) {
    let venv = project.join(".venv");
    if !project.join("uv.lock").is_file() || !venv.is_dir() {
        return;
    }
    let step = StepDef {
        label: "Creating the virtual environment".into(),
        program: "uv".into(),
        args: vec![ArgDef::Plain("sync".into())],
        ..Default::default()
    };
    let made = std::fs::remove_dir_all(&venv)
        .map_err(IdeError::from)
        .and_then(|()| run_step(&step, values, project, tools, owner, cancel, emit));
    if let Err(e) = made {
        emit(ScaffoldEvent::Line { text: e.message });
    }
}

#[cfg(test)]
mod tests;
