//! Up-to-date checks for menu builds (`Build Project` / `Build Module`, #2476).
//!
//! Menu builds have no fingerprint record on the launch path, so a second
//! click always pays a full offline Maven run. This module stores one JSON
//! record per scope (project, or one module file's build) after a successful
//! build and compares it before the next build; on a match the build is
//! skipped entirely. Like launch reuse, timestamp-preserving external edits
//! are re-stamped first so Maven actually recompiles them on the next run.

use super::*;
use std::collections::BTreeSet;
use std::fs;
use std::path::Component;
use std::time::SystemTime;

/// Record of the last successful menu build of one scope.
#[derive(serde::Serialize, serde::Deserialize)]
struct Record {
    fingerprint: LaunchFingerprint,
    /// Output folders of the built projects that existed after the build, relative to the
    /// project. Deleting one outside the IDE (`mvn clean` in a terminal) leaves every input
    /// unchanged, so a build is skipped only while they are all still there.
    #[serde(default)]
    outputs: Vec<PathBuf>,
    /// [`class_files_stamp`] of `outputs`.
    #[serde(default)]
    class_files: Option<String>,
}

/// Fingerprint of the names and sizes of the class files in `dirs`. Several builds write a
/// project's output folders, and one that failed leaves classes out.
pub fn class_files_stamp(dirs: &[PathBuf]) -> String {
    let mut files = Vec::new();
    for (i, dir) in dirs.iter().enumerate() {
        let mut pending = vec![dir.clone()];
        while let Some(folder) = pending.pop() {
            for entry in fs::read_dir(&folder).into_iter().flatten().flatten() {
                let path = entry.path();
                if entry.file_type().is_ok_and(|t| t.is_dir()) {
                    pending.push(path);
                } else if path.extension().is_some_and(|e| e == "class") {
                    let len = entry.metadata().map_or(0, |m| m.len());
                    files.push(format!("{i}\0{}\0{len}\n", path.strip_prefix(dir).unwrap_or(&path).display()));
                }
            }
        }
    }
    files.sort_unstable();
    blake3::hash(files.concat().as_bytes()).to_hex().to_string()
}

/// The build's output folders that exist now, relative to `root`.
fn existing_outputs(root: &Path, fingerprint: &LaunchFingerprint) -> Vec<PathBuf> {
    fingerprint
        .project_dirs()
        .flat_map(|dir| ["target/classes", "target/test-classes"].map(|out| dir.join(out)))
        .filter(|rel| root.join(rel).is_dir())
        .collect()
}

fn record_path(cache: &Path, root: &Path, file: Option<&Path>) -> PathBuf {
    let base = cache.join("menu-build").join("records");
    match file {
        Some(f) => {
            let rel = f.strip_prefix(root).unwrap_or(f).to_string_lossy();
            crate::gradle::state_path(&base, &rel).with_extension("json")
        }
        None => base.join("project.json"),
    }
}

/// Re-stamps files whose content changed without advancing mtime (git
/// checkout, external sync): timestamp-incremental Maven would otherwise skip
/// them as "unchanged" and the rebuild would compile nothing.
pub(super) fn restamp(root: &Path, edits: &[PathBuf]) {
    let now = SystemTime::now();
    for rel in edits {
        let path = root.join(rel);
        let _ = fs::File::options().write(true).open(&path).and_then(|f| f.set_modified(now)).or_else(|_| {
            fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(&path)
                .and_then(|f| f.set_modified(now))
        });
    }
}

/// Whether the inputs of this scope that are checked (see [`builds_outside`](super::builds_outside))
/// are those of its last successful menu build. On a mismatch caused by
/// timestamp-preserving external edits the files are re-stamped first, so the
/// rebuild Maven runs actually recompiles them.
pub fn menu_up_to_date(
    cache: &Path,
    root: &Path,
    model: &BuildModel,
    file: Option<&Path>,
    cancel: &CancellationToken,
) -> bool {
    let plan = match plan(root, model, BuildKind::Build, file, None, None, cancel) {
        Ok(plan) => plan,
        Err(_) => return false,
    };
    if plan.system == BuildSystem::Dotnet {
        return dotnet_menu_up_to_date(cache, root, &plan, cancel);
    }
    let current = match super::fingerprint::menu_fingerprint_for_plan(root, model, file, &plan, cancel) {
        Ok(Some(current)) => current,
        _ => return false,
    };
    let bytes = match fs::read(record_path(cache, root, file)) {
        Ok(bytes) => bytes,
        _ => return false,
    };
    let record: Record = match serde_json::from_slice(&bytes) {
        Ok(record) => record,
        _ => return false,
    };
    if record.fingerprint != current {
        restamp(root, &record.fingerprint.mtime_preserved_edits(&current));
        return false;
    }
    let outputs: Vec<PathBuf> = record.outputs.iter().map(|out| root.join(out)).collect();
    outputs.iter().all(|out| out.is_dir()) && record.class_files == Some(class_files_stamp(&outputs))
}

/// Drops the records of every scope.
pub fn forget_menu_builds(cache: &Path) {
    let base = cache.join("menu-build");
    let _ = fs::remove_dir_all(base.join("records"));
    let _ = fs::remove_dir_all(base.join("dotnet"));
}

/// Records a successful menu build that `started` then as the baseline for future up-to-date
/// checks. An input edited while it ran may not be in the outputs, so nothing is recorded.
/// Failures are swallowed: a missing record only costs one Maven run.
pub fn record_menu_build(
    cache: &Path,
    root: &Path,
    model: &BuildModel,
    file: Option<&Path>,
    started: SystemTime,
    cancel: &CancellationToken,
) {
    let plan = match plan(root, model, BuildKind::Build, file, None, None, cancel) {
        Ok(plan) => plan,
        Err(_) => return,
    };
    if plan.system == BuildSystem::Dotnet {
        record_dotnet_menu_build(cache, root, &plan, started, cancel);
        return;
    }
    let current = match super::fingerprint::menu_fingerprint_for_plan(root, model, file, &plan, cancel) {
        Ok(Some(current)) if !current.edited_since(started) => current,
        _ => return,
    };
    // A torn write fails to parse later and is treated as "no record", so a
    // plain write is enough.
    let path = record_path(cache, root, file);
    if path.parent().is_some_and(|p| fs::create_dir_all(p).is_err()) {
        return;
    }
    let outputs = existing_outputs(root, &current);
    let folders: Vec<PathBuf> = outputs.iter().map(|out| root.join(out)).collect();
    let class_files = Some(class_files_stamp(&folders));
    let bytes = match serde_json::to_vec(&Record { fingerprint: current, outputs, class_files }) {
        Ok(bytes) => bytes,
        _ => return,
    };
    let _ = fs::write(&path, bytes);
}

/// Extensions of the MSBuild project files a .NET build covers.
const DOTNET_PROJECT_EXTENSIONS: [&str; 3] = ["csproj", "fsproj", "vbproj"];
/// Extensions of a .NET solution file.
const DOTNET_SOLUTION_EXTENSIONS: [&str; 2] = ["sln", "slnx"];
/// The project type of a solution folder, which builds nothing.
const SOLUTION_FOLDER: &str = "{2150E333-8FDC-42A3-9474-1A3956D46DE8}";
/// The most project files one record may cover; beyond it the inputs cannot be checked cheaply.
const DOTNET_MAX_PROJECTS: usize = 200;
/// The most input files one record may cover; a larger tree always builds.
const DOTNET_MAX_INPUTS: usize = 50_000;
/// Directories that are not build inputs: VCS and IDE state.
const DOTNET_SKIPPED_DIRS: [&str; 6] = [".git", ".hg", ".svn", ".vs", ".idea", ".openidea"];
/// MSBuild's output folders next to a project file. Elsewhere such a folder can hold sources.
const DOTNET_OUTPUT_DIRS: [&str; 2] = ["bin", "obj"];
/// Build configuration files MSBuild and NuGet read from the project folder and its ancestors.
const DOTNET_CONFIG_FILES: [&str; 6] = [
    "Directory.Build.props",
    "Directory.Build.targets",
    "Directory.Packages.props",
    "global.json",
    "NuGet.config",
    "nuget.config",
];

/// Record of the last successful .NET menu build, keyed by the build target file.
#[derive(serde::Serialize, serde::Deserialize)]
struct DotnetRecord {
    fingerprint: LaunchFingerprint,
    /// `bin` / `obj` folders relative to the project that existed after the build.
    #[serde(default)]
    outputs: Vec<PathBuf>,
    /// Stamp of the files under `outputs` at that build.
    #[serde(default)]
    stamp: String,
}

/// The target file and inputs of one .NET menu build.
struct DotnetSnapshot {
    target: PathBuf,
    projects: Vec<PathBuf>,
    fingerprint: LaunchFingerprint,
}

fn dotnet_extension(path: &Path) -> String {
    path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default()
}

fn is_dotnet_project(path: &Path) -> bool {
    DOTNET_PROJECT_EXTENSIONS.contains(&dotnet_extension(path).as_str())
}

fn is_dotnet_solution(path: &Path) -> bool {
    DOTNET_SOLUTION_EXTENSIONS.contains(&dotnet_extension(path).as_str())
}

/// Collapses `.` and `..` components without touching the filesystem.
fn normalized(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// The `.sln` / `.slnx` / project file the planned `dotnet build` step builds.
fn dotnet_target(plan: &BuildPlan) -> Option<PathBuf> {
    let step = plan.steps.first()?;
    let target = step.cwd.join(step.args.get(1)?.as_str());
    (is_dotnet_project(&target) || is_dotnet_solution(&target)).then_some(normalized(&target))
}

/// Project files listed in a `.sln` or `.slnx` solution; `None` when the file cannot be read or
/// lists a project kind this check cannot follow, so the build runs as before.
fn solution_projects(root: &Path, solution: &Path, cancel: &CancellationToken) -> IdeResult<Option<Vec<PathBuf>>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let Ok(text) = fs::read_to_string(solution) else { return Ok(None) };
    let parent = solution.parent().unwrap_or(Path::new(""));
    let mut projects = Vec::new();
    if dotnet_extension(solution) == "slnx" {
        let Ok(doc) = roxmltree::Document::parse(&text) else { return Ok(None) };
        for node in doc.descendants().filter(|n| n.is_element() && n.tag_name().name().eq_ignore_ascii_case("Project"))
        {
            let Some(path) = node.attribute("Path").or_else(|| node.attribute("path")) else { continue };
            let path = normalized(&parent.join(path.replace('\\', "/")));
            if !is_dotnet_project(&path) || !path.starts_with(root) {
                return Ok(None);
            }
            projects.push(path);
        }
    } else {
        for line in text.lines() {
            let line = line.trim();
            if !line.starts_with("Project(") {
                continue;
            }
            // `Project("{type-guid}") = "Name", "path\App.csproj", "{guid}"`.
            let quoted: Vec<&str> = line.split('"').collect();
            if quoted.len() < 6 {
                continue;
            }
            let rel = quoted[5].trim();
            if rel.is_empty() {
                continue;
            }
            let path = normalized(&parent.join(rel.replace('\\', "/")));
            if is_dotnet_project(&path) {
                if !path.starts_with(root) {
                    return Ok(None);
                }
                projects.push(path);
            } else if !quoted[1].eq_ignore_ascii_case(SOLUTION_FOLDER) {
                // A project of another kind (e.g. `.vcxproj`): its outputs are not tracked here.
                return Ok(None);
            }
        }
    }
    if projects.is_empty() {
        return Ok(None);
    }
    projects.sort();
    projects.dedup();
    Ok(Some(projects))
}

/// The target project and every project it references through `<ProjectReference>`, all inside
/// `root`; `None` when a reference cannot be resolved safely.
fn project_tree(root: &Path, initial: Vec<PathBuf>, cancel: &CancellationToken) -> IdeResult<Option<Vec<PathBuf>>> {
    let mut seen = BTreeSet::new();
    let mut pending = initial;
    while let Some(project) = pending.pop() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !project.is_file() || !project.starts_with(root) {
            return Ok(None);
        }
        if !seen.insert(project.clone()) {
            continue;
        }
        if seen.len() > DOTNET_MAX_PROJECTS {
            return Ok(None);
        }
        let Ok(text) = fs::read_to_string(&project) else { return Ok(None) };
        let Ok(doc) = roxmltree::Document::parse(&text) else { return Ok(None) };
        let parent = project.parent().unwrap_or(Path::new(""));
        for node in doc.descendants() {
            if !node.is_element() || !node.tag_name().name().eq_ignore_ascii_case("ProjectReference") {
                continue;
            }
            let Some(include) = node.attribute("Include") else { continue };
            for part in include.split(';') {
                let part = part.trim();
                if part.is_empty() {
                    continue;
                }
                // Properties and wildcards (`$(RepoRoot)/lib/*.csproj`) cannot be resolved here.
                if part.contains("$(") || part.contains('*') || part.contains('?') {
                    return Ok(None);
                }
                let referenced = normalized(&parent.join(part.replace('\\', "/")));
                if !is_dotnet_project(&referenced) || !referenced.starts_with(root) {
                    return Ok(None);
                }
                if !seen.contains(&referenced) {
                    pending.push(referenced);
                }
            }
        }
    }
    Ok(Some(seen.into_iter().collect()))
}

/// MSBuild files MSBuild loads from the project's ancestor folders.
const DOTNET_MSBUILD_CONFIG_FILES: [&str; 3] =
    ["Directory.Build.props", "Directory.Build.targets", "Directory.Packages.props"];
/// Whether a path written in an MSBuild file stays inside `root`. `false` when it is spelled
/// with MSBuild properties or item references (so it cannot be resolved here) or resolves
/// outside `root`: a change there is not among the root's inputs and would go unnoticed, so the
/// build always runs. A wildcard below `root` only matches files that are inputs anyway.
fn msbuild_path_inside(root: &Path, base: &Path, raw: &str) -> bool {
    let raw = raw.trim();
    if raw.is_empty() {
        return true;
    }
    if raw.contains("$(") || raw.contains("@(") || raw.contains("%(") {
        return false;
    }
    let path = raw.replace('\\', "/");
    // `a/*/../../..` leaves a folder that is not known here.
    let mut parts = path.split('/').skip_while(|part| !part.contains(['*', '?']));
    !parts.any(|part| part == "..") && normalized(&base.join(path)).starts_with(root)
}

/// Whether every path the build's MSBuild files reference stays inside `root`: the project
/// files, the `.props` / `.targets` they import and the ancestor `Directory.Build.*` files.
/// Items of any kind (`Compile`, `Content`, `Protobuf`…), `Import` projects and `Reference`
/// `HintPath`s outside the root would not be watched, so such a build always runs.
fn dotnet_paths_inside_root(root: &Path, projects: &[PathBuf], cancel: &CancellationToken) -> IdeResult<bool> {
    let mut seen = BTreeSet::new();
    let mut pending: Vec<PathBuf> = projects.to_vec();
    for project in projects {
        let mut dir = project.parent();
        while let Some(current) = dir {
            for name in DOTNET_MSBUILD_CONFIG_FILES {
                let candidate = current.join(name);
                if candidate.is_file() {
                    pending.push(candidate);
                }
            }
            dir = current.parent();
        }
    }
    while let Some(file) = pending.pop() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !seen.insert(file.clone()) {
            continue;
        }
        let Ok(text) = fs::read_to_string(&file) else { return Ok(false) };
        let Ok(doc) = roxmltree::Document::parse(&text) else { return Ok(false) };
        let parent = file.parent().unwrap_or(Path::new(""));
        for node in doc.descendants().filter(|n| n.is_element()) {
            let name = node.tag_name().name();
            if name.eq_ignore_ascii_case("Import") {
                // SDK imports resolve from the SDK installation, not from the project folder.
                if node.attribute("Sdk").is_some() {
                    continue;
                }
                let Some(project) = node.attribute("Project") else { continue };
                if !msbuild_path_inside(root, parent, project) {
                    return Ok(false);
                }
                // The files a wildcard imports are not read here.
                if project.contains(['*', '?']) {
                    return Ok(false);
                }
                let imported = normalized(&parent.join(project.trim().replace('\\', "/")));
                // A missing optional import (`Condition="Exists(...)"`) has nothing to watch.
                if imported.is_file() {
                    pending.push(imported);
                }
                continue;
            }
            // Names such as a package's or an assembly's resolve below the project and pass.
            for part in node.attribute("Include").unwrap_or_default().split(';') {
                if !msbuild_path_inside(root, parent, part) {
                    return Ok(false);
                }
            }
            if name.eq_ignore_ascii_case("Reference") {
                for child in
                    node.children().filter(|c| c.is_element() && c.tag_name().name().eq_ignore_ascii_case("HintPath"))
                {
                    if let Some(text) = child.text()
                        && !msbuild_path_inside(root, parent, text)
                    {
                        return Ok(false);
                    }
                }
            }
        }
    }
    Ok(true)
}

/// Every build input of the snapshot: the files under `root` except VCS, IDE state and MSBuild
/// output folders, plus the MSBuild / NuGet files from the projects' ancestor folders.
fn dotnet_input_files(
    root: &Path,
    projects: &[PathBuf],
    cache: &Path,
    cancel: &CancellationToken,
) -> IdeResult<Option<Vec<PathBuf>>> {
    let mut files = BTreeSet::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(folder) = pending.pop() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if folder == cache {
            continue;
        }
        let Ok(entries) = fs::read_dir(&folder) else { return Ok(None) };
        let Ok(entries) = entries.collect::<Result<Vec<_>, _>>() else { return Ok(None) };
        let has_project = entries.iter().any(|entry| is_dotnet_project(&entry.path()));
        let outputs: &[&str] = if has_project { &DOTNET_OUTPUT_DIRS } else { &[] };
        for entry in entries {
            let Ok(kind) = entry.file_type() else { return Ok(None) };
            if kind.is_symlink() {
                return Ok(None);
            }
            let path = entry.path();
            if kind.is_dir() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if DOTNET_SKIPPED_DIRS.iter().chain(outputs).any(|skip| name.eq_ignore_ascii_case(skip)) {
                    continue;
                }
                pending.push(path);
            } else if kind.is_file() {
                files.insert(path);
                if files.len() > DOTNET_MAX_INPUTS {
                    return Ok(None);
                }
            } else {
                return Ok(None);
            }
        }
    }
    for project in projects {
        let mut dir = project.parent();
        while let Some(current) = dir {
            for name in DOTNET_CONFIG_FILES {
                let candidate = current.join(name);
                if candidate.is_file() {
                    files.insert(candidate);
                }
            }
            dir = current.parent();
        }
    }
    if files.len() > DOTNET_MAX_INPUTS {
        return Ok(None);
    }
    Ok(Some(files.into_iter().collect()))
}

/// The project's existing `bin` and `obj` folders, relative to `root`.
fn dotnet_output_dirs(root: &Path, projects: &[PathBuf]) -> Vec<PathBuf> {
    let mut dirs = BTreeSet::new();
    for project in projects {
        let Some(parent) = project.parent() else { continue };
        for name in DOTNET_OUTPUT_DIRS {
            let folder = normalized(&parent.join(name));
            if folder.is_dir()
                && let Ok(rel) = folder.strip_prefix(root)
            {
                dirs.insert(rel.to_path_buf());
            }
        }
    }
    dirs.into_iter().collect()
}

/// Stamp of every file under `dirs`: relative path, byte length and mtime. `None` when an
/// output folder is missing or unreadable, or holds no built assembly (`.dll` / `.exe` in `bin`).
fn dotnet_outputs_stamp(root: &Path, dirs: &[PathBuf], cancel: &CancellationToken) -> IdeResult<Option<String>> {
    let mut lines = Vec::new();
    let mut assembly = false;
    for rel in dirs {
        let folder = root.join(rel);
        let is_bin = rel.file_name().is_some_and(|n| n.eq_ignore_ascii_case("bin"));
        let mut pending = vec![folder];
        while let Some(current) = pending.pop() {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let Ok(entries) = fs::read_dir(&current) else { return Ok(None) };
            for entry in entries {
                let Ok(entry) = entry else { return Ok(None) };
                let Ok(kind) = entry.file_type() else { return Ok(None) };
                if kind.is_symlink() {
                    return Ok(None);
                }
                let path = entry.path();
                if kind.is_dir() {
                    pending.push(path);
                    continue;
                }
                if !kind.is_file() {
                    return Ok(None);
                }
                let Ok(meta) = entry.metadata() else { return Ok(None) };
                let Ok(modified) = meta.modified() else { return Ok(None) };
                let Ok(age) = modified.duration_since(std::time::UNIX_EPOCH) else { return Ok(None) };
                let rel_path = path.strip_prefix(root).unwrap_or(&path);
                if is_bin && matches!(dotnet_extension(&path).as_str(), "dll" | "exe") {
                    assembly = true;
                }
                lines.push(format!("{}\0{}\0{}", rel_path.to_string_lossy(), meta.len(), age.as_nanos()));
            }
        }
    }
    if lines.is_empty() || !assembly {
        return Ok(None);
    }
    lines.sort_unstable();
    Ok(Some(blake3::hash(lines.concat().as_bytes()).to_hex().to_string()))
}

fn dotnet_record_path(cache: &Path, root: &Path, target: &Path) -> PathBuf {
    let rel = target.strip_prefix(root).unwrap_or(target).to_string_lossy().replace('\\', "/");
    crate::gradle::state_path(&cache.join("menu-build").join("dotnet"), &rel).with_extension("json")
}

/// The target, project set and input fingerprint of a .NET menu build; `None` when the inputs
/// cannot be resolved safely (the build then runs as before).
fn dotnet_snapshot(
    root: &Path,
    plan: &BuildPlan,
    cache: &Path,
    cancel: &CancellationToken,
) -> IdeResult<Option<DotnetSnapshot>> {
    let Some(target) = dotnet_target(plan) else { return Ok(None) };
    if !target.starts_with(root) {
        return Ok(None);
    }
    let initial = if is_dotnet_solution(&target) {
        match solution_projects(root, &target, cancel)? {
            Some(projects) => projects,
            None => return Ok(None),
        }
    } else {
        vec![target.clone()]
    };
    let Some(projects) = project_tree(root, initial, cancel)? else { return Ok(None) };
    if !dotnet_paths_inside_root(root, &projects, cancel)? {
        return Ok(None);
    }
    let Some(inputs) = dotnet_input_files(root, &projects, cache, cancel)? else { return Ok(None) };
    let steps: Vec<_> = plan.steps.iter().map(|s| (&s.program, &s.args, &s.cwd, &s.env)).collect();
    let relative = |p: &Path| p.strip_prefix(root).unwrap_or(p).to_string_lossy().into_owned();
    let parameters = serde_json::to_string(&(
        "dotnet-menu-build",
        relative(&target),
        projects.iter().map(|p| relative(p)).collect::<Vec<_>>(),
        steps,
    ))
    .map_err(|e| IdeError::internal(e.to_string()))?;
    let files = super::fingerprint::scan_all(root, inputs, cancel)?;
    Ok(Some(DotnetSnapshot { target, projects, fingerprint: LaunchFingerprint::new(parameters, files) }))
}

fn dotnet_menu_up_to_date(cache: &Path, root: &Path, plan: &BuildPlan, cancel: &CancellationToken) -> bool {
    let Ok(Some(snapshot)) = dotnet_snapshot(root, plan, cache, cancel) else { return false };
    let Ok(bytes) = fs::read(dotnet_record_path(cache, root, &snapshot.target)) else { return false };
    let Ok(record) = serde_json::from_slice::<DotnetRecord>(&bytes) else { return false };
    if record.fingerprint != snapshot.fingerprint {
        return false;
    }
    let outputs = dotnet_output_dirs(root, &snapshot.projects);
    if outputs != record.outputs {
        return false;
    }
    matches!(dotnet_outputs_stamp(root, &outputs, cancel), Ok(Some(stamp)) if stamp == record.stamp)
}

fn record_dotnet_menu_build(
    cache: &Path,
    root: &Path,
    plan: &BuildPlan,
    started: SystemTime,
    cancel: &CancellationToken,
) {
    let Ok(Some(snapshot)) = dotnet_snapshot(root, plan, cache, cancel) else { return };
    // An input edited while the build ran may not be in the outputs, so nothing is recorded.
    if snapshot.fingerprint.any_edited_since(started) {
        return;
    }
    let outputs = dotnet_output_dirs(root, &snapshot.projects);
    let Ok(Some(stamp)) = dotnet_outputs_stamp(root, &outputs, cancel) else { return };
    let path = dotnet_record_path(cache, root, &snapshot.target);
    if path.parent().is_some_and(|p| fs::create_dir_all(p).is_err()) {
        return;
    }
    let bytes = match serde_json::to_vec(&DotnetRecord { fingerprint: snapshot.fingerprint, outputs, stamp }) {
        Ok(bytes) => bytes,
        _ => return,
    };
    let _ = fs::write(&path, bytes);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, rel: &str, value: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, value).unwrap();
    }

    fn fixture(root: &Path) -> BuildModel {
        maven_two_module(root, "int x;");
        BuildModel { maven: Some(maven::load(root)), ..Default::default() }
    }

    fn maven_two_module(root: &Path, extra_app: &str) {
        write(
            root,
            "pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging><modules><module>app</module><module>lib</module></modules></project>"#,
        );
        write(
            root,
            "app/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent><artifactId>app</artifactId><dependencies><dependency><groupId>t</groupId><artifactId>lib</artifactId><version>1</version></dependency></dependencies></project>"#,
        );
        write(
            root,
            "lib/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent><artifactId>lib</artifactId></project>"#,
        );
        write(root, "app/src/main/java/t/A.java", &format!("package t; public class A {{ {extra_app} }}"));
        write(root, "lib/src/main/java/t/L.java", "package t; public class L {}");
    }

    #[test]
    fn record_then_skip_without_changes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let file = root.join("app/src/main/java/t/A.java");
        let cancel = CancellationToken::new();

        assert!(!menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
        record_menu_build(&cache, root, &model, Some(&file), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
        // The project scope is independent of the module scope.
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));
        record_menu_build(&cache, root, &model, None, SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
    }

    #[test]
    fn records_of_a_project_outside_the_root_stay_in_the_cache() {
        let dir = tempfile::tempdir().unwrap();
        let base = &ide_core::canonicalize(dir.path()).unwrap();
        let (root, cache, cancel) = (&base.join("app"), &base.join("app/cache"), CancellationToken::new());
        let project = |name: &str| {
            format!("<project><groupId>t</groupId><artifactId>{name}</artifactId><version>1</version></project>")
        };
        write(root, "pom.xml", &project("app"));
        let source = "src/main/java/A.java";
        write(root, source, "class A { int a; }");
        write(base, "lib/pom.xml", &project("lib"));
        write(base, "lib/src/main/java/L.java", "class L {}");
        write(base, "lib/package.json", "mine");
        write(base, "lib.json", "mine");
        let settings = ide_core::settings::MavenSettings {
            linked_projects: vec![base.join("lib/pom.xml").to_string_lossy().replace('\\', "/")],
            ..Default::default()
        };
        let model = crate::load_linked(root, cache, None, &settings, &Default::default(), &Default::default());
        let files = ["lib", "lib/pom.xml", "lib/package.json", "lib/src/main/java/L.java"].map(|f| base.join(f));
        for file in &files {
            record_menu_build(cache, root, &model, Some(file), SystemTime::now(), &cancel);
        }
        record_menu_build(cache, root, &model, None, SystemTime::now(), &cancel);
        record_module_build(cache, root, &model, SystemTime::now(), &cancel);
        let names = |dir: &Path| {
            let entries = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap());
            entries.collect::<std::collections::BTreeSet<_>>().into_iter().collect::<Vec<_>>()
        };
        assert_eq!(names(base), ["app", "lib", "lib.json"]);
        assert_eq!(names(&base.join("lib")), ["package.json", "pom.xml", "src"]);
        assert_eq!(names(&base.join("lib/src/main/java")), ["L.java"]);
        for file in ["lib.json", "lib/package.json"] {
            assert_eq!(fs::read_to_string(base.join(file)).unwrap(), "mine");
        }

        for file in &files {
            assert!(menu_up_to_date(cache, root, &model, Some(file), &cancel), "{file:?}");
            assert!(builds_outside(root, &model, Some(file)), "{file:?}");
        }
        let inside = root.join(source);
        assert!(!builds_outside(root, &model, Some(&inside)));
        assert!(menu_up_to_date(cache, root, &model, None, &cancel));
        assert!(builds_outside(root, &model, None));
        let step = |p: &maven::MavenProject, _: &[String]| {
            Ok(BuildStep::new(&p.command, &["-B"], &subdir(root, &p.dir), Format::Maven))
        };
        let mut narrowing = super::super::Narrowing { cache, unchanged: Default::default(), left_only: false };
        let maven = model.maven.as_ref().unwrap();
        let steps = super::super::modules::narrowed_maven_steps(&mut narrowing, root, maven, &step, &cancel);
        let folders: Vec<_> = steps.unwrap().unwrap().into_iter().map(|step| step.cwd).collect();
        assert_eq!(folders, [base.join("lib")]);
        assert!(narrowing.unchanged.contains(&base.join("lib/src/main/java/L.java")));

        // An edit inside that keeps the time is still made visible to Maven.
        let modified = fs::metadata(&inside).unwrap().modified().unwrap();
        write(root, source, "class A { int b; }");
        fs::File::options().write(true).open(&inside).unwrap().set_modified(modified).unwrap();
        assert!(!menu_up_to_date(cache, root, &model, None, &cancel));
        assert!(fs::metadata(&inside).unwrap().modified().unwrap() > modified);
    }

    #[test]
    fn deleted_outputs_invalidate_the_record() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        for out in ["app/target/classes/t", "lib/target/classes/t", "app/target/test-classes"] {
            fs::create_dir_all(root.join(out)).unwrap();
        }
        record_menu_build(&cache, root, &model, None, SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
        // `mvn clean` outside the IDE: no input changed, but the classes are gone.
        fs::remove_dir_all(root.join("lib/target")).unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));
        fs::create_dir_all(root.join("lib/target/classes")).unwrap();
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
    }

    #[test]
    fn a_class_another_build_removed_or_replaced_invalidates_the_record() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        write(root, "lib/target/classes/t/L.class", "class L");
        write(root, "lib/target/classes/t/M.class", "class M");
        record_menu_build(&cache, root, &model, None, SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
        write(root, "lib/target/classes/t/L.class", "class L with more");
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));
        write(root, "lib/target/classes/t/L.class", "class L");
        fs::remove_file(root.join("lib/target/classes/t/M.class")).unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));
    }

    #[test]
    fn edit_invalidates_and_rerecord_restores_skip() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let file = root.join("app/src/main/java/t/A.java");
        let cancel = CancellationToken::new();

        record_menu_build(&cache, root, &model, Some(&file), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
        write(root, "app/src/main/java/t/A.java", "package t; public class A { int y; }");
        assert!(!menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
        record_menu_build(&cache, root, &model, Some(&file), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
    }

    #[test]
    fn mtime_preserved_edit_forces_rebuild_and_restamps() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let rel = "app/src/main/java/t/A.java";
        let file = root.join(rel);
        let cancel = CancellationToken::new();

        record_menu_build(&cache, root, &model, Some(&file), SystemTime::now(), &cancel);
        let before = fs::metadata(&file).unwrap().modified().unwrap();
        // Same length, same mtime, different content: an external edit that
        // preserved the timestamp.
        write(root, rel, "package t; public class A { int z; }");
        fs::File::options().write(true).open(&file).and_then(|f| f.set_modified(before)).unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
        assert!(fs::metadata(&file).unwrap().modified().unwrap() > before);
    }

    #[test]
    fn corrupt_record_never_skips() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let file = root.join("app/src/main/java/t/A.java");
        let cancel = CancellationToken::new();

        fs::create_dir_all(cache.join("menu-build").join("records").join("app/src/main/java/t")).unwrap();
        fs::write(cache.join("menu-build").join("records").join("app/src/main/java/t/A.json"), b"{not json").unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
    }

    #[test]
    fn unsupported_builds_never_skip() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        write(root, "other/Main.java", "public class Main {}");
        let cache = root.join("cache");
        let cancel = CancellationToken::new();

        // A file outside any non-aggregator module has no fingerprint.
        let stray = root.join("other/Main.java");
        record_menu_build(&cache, root, &model, Some(&stray), SystemTime::now(), &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, Some(&stray), &cancel));
    }

    #[test]
    fn a_file_edited_while_the_build_ran_is_not_recorded_as_built() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let started = SystemTime::now();
        let source = root.join("app/src/main/java/t/A.java");
        fs::write(&source, "package t; public class A { int edited; }").unwrap();
        fs::File::options()
            .write(true)
            .open(&source)
            .unwrap()
            .set_modified(started + std::time::Duration::from_secs(1))
            .unwrap();
        record_menu_build(&cache, root, &model, None, started, &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));

        let started = started + std::time::Duration::from_secs(2);
        record_menu_build(&cache, root, &model, None, started, &cancel);
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
    }

    fn dotnet_project(extra: &str) -> String {
        format!(
            r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>{extra}</Project>"#
        )
    }

    fn dotnet_fixture(root: &Path) {
        write(root, "App/App.csproj", &dotnet_project(""));
        write(root, "App/Program.cs", "System.Console.WriteLine(\"hi\");\n");
        write(root, "App/bin/Debug/net8.0/App.dll", "assembly");
        write(root, "App/obj/Debug/net8.0/App.AssemblyInfo.cs", "class AssemblyInfo {}");
    }

    #[test]
    fn dotnet_record_then_skip_and_input_changes_invalidate() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        dotnet_fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let model = BuildModel::default();
        let project = root.join("App/App.csproj");

        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        // A source edit invalidates the record; re-recording restores the skip.
        write(root, "App/Program.cs", "System.Console.WriteLine(\"bye\");\n");
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        // Changing the project file (configuration / dependencies) invalidates it.
        write(
            root,
            "App/App.csproj",
            r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>"#,
        );
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        // A Directory.Build.props from an ancestor folder is an input too.
        write(root, "Directory.Build.props", "<Project></Project>");
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        write(root, "Directory.Build.props", "<Project><PropertyGroup></PropertyGroup></Project>");
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
    }

    #[test]
    fn dotnet_mtime_preserved_source_edit_invalidates() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        dotnet_fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let model = BuildModel::default();
        let project = root.join("App/App.csproj");
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        let source = root.join("App/Program.cs");
        let before = fs::metadata(&source).unwrap().modified().unwrap();
        write(root, "App/Program.cs", "System.Console.WriteLine(\"no\");\n");
        fs::File::options().write(true).open(&source).unwrap().set_modified(before).unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
    }

    #[test]
    fn dotnet_missing_or_changed_outputs_invalidate() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        dotnet_fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let model = BuildModel::default();
        let project = root.join("App/App.csproj");

        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        fs::remove_file(root.join("App/bin/Debug/net8.0/App.dll")).unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        write(root, "App/bin/Debug/net8.0/App.dll", "assembly");
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        // Another build wrote an extra output file.
        write(root, "App/bin/Debug/net8.0/App.pdb", "pdb");
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        // Outputs deleted outside the IDE.
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        fs::remove_dir_all(root.join("App/bin")).unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        // A build that left no built assembly is not recorded at all.
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(root, "App/App.csproj", &dotnet_project(""));
        write(root, "App/Program.cs", "class Program {}");
        write(root, "App/obj/Debug/net8.0/App.AssemblyInfo.cs", "class AssemblyInfo {}");
        let cache = root.join("cache");
        let project = root.join("App/App.csproj");
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
    }

    #[test]
    fn dotnet_project_references_are_inputs_and_unsafe_ones_never_skip() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let workspace = base.join("workspace");
        let root = workspace.as_path();
        let cache = workspace.join("cache");
        let cancel = CancellationToken::new();
        let model = BuildModel::default();
        write(
            root,
            "App/App.csproj",
            &dotnet_project(r#"<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup>"#),
        );
        write(root, "App/Program.cs", "class Program {}");
        write(root, "Lib/Lib.csproj", &dotnet_project(""));
        write(root, "Lib/Class1.cs", "class Class1 {}");
        write(root, "App/bin/Debug/net8.0/App.dll", "app");
        write(root, "Lib/bin/Debug/net8.0/Lib.dll", "lib");
        let project = workspace.join("App/App.csproj");

        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        // Editing the referenced project invalidates the record.
        write(root, "Lib/Class1.cs", "class Class1 { int x; }");
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        // A reference outside the project root cannot be checked safely: always build.
        write(base, "outside/Out.csproj", &dotnet_project(""));
        write(
            root,
            "App/App.csproj",
            &dotnet_project(r#"<ItemGroup><ProjectReference Include="../../outside/Out.csproj" /></ItemGroup>"#),
        );
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        // A missing reference, or one spelled with MSBuild properties/wildcards, also builds.
        write(
            root,
            "App/App.csproj",
            &dotnet_project(r#"<ItemGroup><ProjectReference Include="../Missing/Missing.csproj" /></ItemGroup>"#),
        );
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
        write(
            root,
            "App/App.csproj",
            &dotnet_project(r#"<ItemGroup><ProjectReference Include="$(RepoRoot)/Lib/Lib.csproj" /></ItemGroup>"#),
        );
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
    }

    #[test]
    fn dotnet_solution_target_records_and_invalidates_with_listed_projects() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(
            root,
            "App.sln",
            "Microsoft Visual Studio Solution File, Format Version 12.00\nProject(\"{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}\") = \"Api\", \"Api\\Api.csproj\", \"{11111111-1111-1111-1111-111111111111}\"\nEndProject\n",
        );
        write(root, "Api/Api.csproj", &dotnet_project(""));
        write(root, "Api/Program.cs", "class Program {}");
        write(root, "Api/bin/Debug/net8.0/Api.dll", "api");
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let model = BuildModel::default();

        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));
        record_menu_build(&cache, root, &model, None, SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
        write(root, "Api/Program.cs", "class Program { int x; }");
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));

        // A solution folder builds nothing; a project of another kind is not followed.
        let solution = fs::read_to_string(root.join("App.sln")).unwrap();
        let entry =
            |kind: &str, path: &str| format!("Project(\"{kind}\") = \"X\", \"{path}\", \"{{2}}\"\nEndProject\n");
        for (extra, skips) in [
            (entry("{2150E333-8FDC-42A3-9474-1A3956D46DE8}", "v1.0"), true),
            (entry("{8BC9CEB8-8B4A-11D0-8D11-00A0C91BC942}", "Native.vcxproj"), false),
        ] {
            write(root, "App.sln", &format!("{solution}{extra}"));
            record_menu_build(&cache, root, &model, None, SystemTime::now(), &cancel);
            assert_eq!(menu_up_to_date(&cache, root, &model, None, &cancel), skips, "{extra}");
        }
    }

    #[test]
    fn dotnet_wildcards_and_source_folders_named_bin_are_inputs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        dotnet_fixture(root);
        write(
            root,
            "App/App.csproj",
            &dotnet_project(
                r#"<ItemGroup><PackageReference Include="Serilog" Version="$(V)" /><Content Include="data/**" /></ItemGroup>"#,
            ),
        );
        write(root, "App/data/a.json", "{}");
        write(root, "App/Tools/bin/Tool.cs", "class Tool {}");
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let model = BuildModel::default();
        let project = root.join("App/App.csproj");
        for (file, text) in [("App/data/a.json", "{ }"), ("App/Tools/bin/Tool.cs", "class Tool { int x; }")] {
            record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
            assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
            write(root, file, text);
            assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel), "{file}");
        }
    }

    #[test]
    fn dotnet_edit_while_the_build_ran_is_not_recorded_as_built() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        dotnet_fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let model = BuildModel::default();
        let project = root.join("App/App.csproj");
        let started = SystemTime::now();
        let source = root.join("App/Program.cs");
        write(root, "App/Program.cs", "System.Console.WriteLine(\"edited\");\n");
        fs::File::options()
            .write(true)
            .open(&source)
            .unwrap()
            .set_modified(started + std::time::Duration::from_secs(1))
            .unwrap();
        record_menu_build(&cache, root, &model, Some(&project), started, &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        let started = started + std::time::Duration::from_secs(2);
        record_menu_build(&cache, root, &model, Some(&project), started, &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
    }

    #[test]
    fn dotnet_inputs_outside_the_root_always_build() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let root = base.join("workspace");
        let root = root.as_path();
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let model = BuildModel::default();
        let project = root.join("App/App.csproj");
        write(root, "App/Program.cs", "class Program {}");
        write(root, "App/Lib/Shared.cs", "class Shared {}");
        write(root, "App/Lib/Shared.dll", "dll");
        write(root, "App/bin/Debug/net8.0/App.dll", "app");
        write(base, "outside/Shared.cs", "class Shared {}");
        write(base, "outside/Shared.dll", "dll");
        write(base, "outside/common.props", "<Project></Project>");

        // Paths inside the root are inputs like any other file and still skip.
        write(
            root,
            "App/App.csproj",
            &dotnet_project(
                r#"<ItemGroup><Compile Include="Lib/Shared.cs" /><EmbeddedResource Include="Lib/Shared.cs" /><AdditionalFiles Include="Lib/Shared.cs" /><Reference Include="Shared"><HintPath>Lib/Shared.dll</HintPath></Reference></ItemGroup>"#,
            ),
        );
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        // Items, imports and references that point outside the root cannot be watched: always build.
        for extra in [
            r#"<ItemGroup><Compile Include="../../outside/Shared.cs" /></ItemGroup>"#,
            r#"<ItemGroup><EmbeddedResource Include="../../outside/Shared.cs" /></ItemGroup>"#,
            r#"<ItemGroup><AdditionalFiles Include="../../outside/Shared.cs" /></ItemGroup>"#,
            r#"<ItemGroup><Reference Include="Shared"><HintPath>../../outside/Shared.dll</HintPath></Reference></ItemGroup>"#,
            r#"<Import Project="../../outside/common.props" />"#,
            r#"<Import Project="*.props" />"#,
            r#"<ItemGroup><Content Include="../../outside/*.json" CopyToOutputDirectory="PreserveNewest" /></ItemGroup>"#,
            r#"<ItemGroup><None Include="Lib/*/../../../../outside/a.txt" /></ItemGroup>"#,
            r#"<ItemGroup><Protobuf Include="$(Protos)/a.proto" /></ItemGroup>"#,
        ] {
            write(root, "App/App.csproj", &dotnet_project(extra));
            record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
            assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel), "{extra}");
        }
    }

    #[test]
    fn dotnet_imported_msbuild_files_outside_the_root_always_build() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let root = base.join("workspace");
        let root = root.as_path();
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let model = BuildModel::default();
        let project = root.join("App/App.csproj");
        write(root, "App/Program.cs", "class Program {}");
        write(root, "App/bin/Debug/net8.0/App.dll", "app");
        write(base, "outside/Shared.cs", "class Shared {}");
        write(root, "App/App.csproj", &dotnet_project(r#"<Import Project="Local.props" />"#));

        // An imported .props file can point outside the root too.
        write(
            root,
            "App/Local.props",
            r#"<Project><ItemGroup><Compile Include="../../outside/Shared.cs" /></ItemGroup></Project>"#,
        );
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        // Pointing back inside the root, the build skips again.
        write(root, "App/Local.props", r#"<Project><ItemGroup><Compile Include="Program.cs" /></ItemGroup></Project>"#);
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&project), &cancel));

        // An ancestor Directory.Build.props is inspected as well.
        write(
            base,
            "Directory.Build.props",
            r#"<Project><ItemGroup><Compile Include="outside/Shared.cs" /></ItemGroup></Project>"#,
        );
        record_menu_build(&cache, root, &model, Some(&project), SystemTime::now(), &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, Some(&project), &cancel));
    }
}
