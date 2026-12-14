//! `import` and `run`: expand one `run` directive into the requests it sends.
//!
//! Paths are relative to the file that contains the directive. `{{…}}` in a path
//! is rejected before any disk check, then the path is compared with the project
//! root lexically (so a missing file outside the project is not "not found"),
//! then it must exist, then [`crate::outside_project`] follows symlinks.

use crate::budget::{Budget, MAX_BYTES};
use crate::parse::{self, Entry, HttpFile, Import, RunDirective};
use ide_core::CancellationToken;
use ide_core::{IdeError, IdeResult, IpcPath};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

/// Bounds on what one `run` may expand to. Depth alone does not limit it: files that run each
/// other several times grow exponentially, and every step carries its file's text to the UI.
const MAX_EXPANSION: usize = 1000;

const MAX_LISTED_HITS: usize = 20;

/// One request a `run` expands to. `file` is the file that contains the request.
/// `overrides` are closest-to-the-user first: an outer `(@…)` wins over an inner one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunStep {
    pub file: IpcPath,
    pub text: String,
    pub index: u32,
    pub overrides: Vec<(String, String)>,
}

struct Loaded {
    path: PathBuf,
    text: String,
}

/// Expands the `run` entry `index` of `text`. `file` is the file that contains it
/// (`None` for an unsaved buffer). Does not send anything.
pub fn resolve_run(file: Option<&Path>, text: &str, index: u32, root: Option<&Path>) -> IdeResult<Vec<RunStep>> {
    resolve_run_cancellable(file, text, index, root, &CancellationToken::new())
}

pub fn resolve_run_cancellable(
    file: Option<&Path>,
    text: &str,
    index: u32,
    root: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<Vec<RunStep>> {
    let budget = Budget::new(cancel);
    budget.check()?;
    let file = file.ok_or_else(|| IdeError::invalid("save the file to use run"))?;
    let root = root.ok_or_else(|| IdeError::invalid("save the file to use run"))?;
    if !budget.charge(text.len()) {
        return Err(at("run expands to too much: more than 64 MB of text", file, root, 0));
    }
    let parsed = parse::parse_cancellable(text, cancel)?;
    let entry =
        parsed.entries.get(index as usize).ok_or_else(|| IdeError::not_found(format!("no run #{}", index + 1)))?;
    let Entry::Run(directive) = entry else {
        let line = match entry {
            Entry::Request(request) => request.block.line,
            Entry::Run(run) => run.block.line,
        };
        return Err(IdeError::invalid(format!("line {} is not a run directive", line + 1)));
    };

    // The project root and the caller are canonical so a lexical `./file` stays
    // inside the root (`/var` on macOS is a symlink of `/private/var`).
    let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let caller = std::fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    // `run #name` from the caller itself passes through no path check.
    if !caller.starts_with(&root) {
        return Err(IdeError::invalid(format!("`{}` is outside the project", label(&caller, &root))));
    }
    let mut stack = vec![caller.clone()];
    let mut chain = vec![label(&caller, &root)];
    expand_directive(
        &parsed,
        text,
        &caller,
        directive,
        1,
        &[],
        &mut Expand { root: &root, stack: &mut stack, chain: &mut chain, entries: 0, budget },
    )
}

struct Expand<'a> {
    root: &'a Path,
    stack: &'a mut Vec<PathBuf>,
    chain: &'a mut Vec<String>,
    /// `run` lines expanded and requests collected so far.
    entries: usize,
    budget: Budget,
}

impl Expand<'_> {
    fn count(&mut self, bytes: usize, container: &Path, line: u32) -> IdeResult<()> {
        self.entries += 1;
        if self.entries > MAX_EXPANSION || !self.budget.charge(bytes) {
            return Err(self.failure(container, line));
        }
        Ok(())
    }

    fn failure(&self, container: &Path, line: u32) -> IdeError {
        if self.budget.cancel.is_cancelled() { IdeError::cancelled() } else { self.too_much(container, line) }
    }

    fn read(&self, path: &Path, container: &Path, line: u32) -> IdeResult<String> {
        let bytes = self.budget.read(path).map_err(|e| {
            if self.budget.active() {
                at(format!("file `{}` not found: {}", label(path, self.root), e.message), container, self.root, line)
            } else {
                self.failure(container, line)
            }
        })?;
        String::from_utf8(bytes).map_err(|e| at(format!("{}: {e}", label(path, self.root)), container, self.root, line))
    }

    fn too_much(&self, container: &Path, line: u32) -> IdeError {
        let limit = if self.entries > MAX_EXPANSION {
            format!("{MAX_EXPANSION} requests and run lines")
        } else {
            format!("{} MB of text", MAX_BYTES >> 20)
        };
        let message = format!("run expands to too much: more than {limit}: {}", self.chain.join(", "));
        at(message, container, self.root, line)
    }
}

fn size_of_overrides(overrides: &[(String, String)]) -> usize {
    overrides.iter().map(|(name, value)| name.len() + value.len()).sum()
}

/// How a file is named in messages: relative to the project, so equal file names stay apart.
fn label(path: &Path, root: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

/// `line` is the 0-based line of the directive in `file`.
fn at(message: impl std::fmt::Display, file: &Path, root: &Path, line: u32) -> IdeError {
    IdeError::invalid(format!("{message} ({}, line {})", label(file, root), line + 1))
}

fn expand_directive(
    parsed: &HttpFile,
    text: &str,
    container: &Path,
    directive: &RunDirective,
    depth: u32,
    outer: &[(String, String)],
    walk: &mut Expand<'_>,
) -> IdeResult<Vec<RunStep>> {
    walk.budget.check()?;
    let overrides = merge_overrides(outer, &directive.overrides);
    let root = walk.root;
    let line = directive.block.line;
    let fail = |message: String| at(message, container, root, line);
    walk.count(size_of_overrides(&overrides), container, line)?;
    // Every import of the file that contains this `run` is loaded, even when the
    // name is found in the file itself.
    let imports = load_imports(parsed, container, Some(line), walk)?;
    let imported_bytes = imports.iter().map(|i| i.text.len()).sum::<usize>();
    let too_deep = |chain: &[String]| fail(format!("run nesting is deeper than 8: {}", chain.join(", ")));
    if let Some(name) = directive.target.strip_prefix('#') {
        if depth > 8 {
            return Err(too_deep(walk.chain));
        }
        let hit = resolve_name(name, container, text, &imports, walk, line)?;
        // Only the selected text survives in the step.
        walk.budget.release(imported_bytes);
        walk.count(hit.text.len(), container, line)?;
        return Ok(vec![RunStep {
            file: hit.file.to_path_buf().into(),
            text: hit.text.to_owned(),
            index: hit.index,
            overrides,
        }]);
    }
    // Only loaded to report a broken one: do not hold them through the nesting below.
    drop(imports);
    walk.budget.release(imported_bytes);
    if !parse::is_http_ext(&directive.target) {
        return Err(fail(format!("run target `{}` must be an .http or .rest file", directive.target)));
    }
    let path = resolve_path(&directive.target, container, root).map_err(fail)?;
    walk.chain.push(label(&path, root));
    if walk.stack.contains(&path) {
        return Err(fail(format!("run cycle: {}", walk.chain.join(", "))));
    }
    if depth > 8 {
        return Err(too_deep(walk.chain));
    }
    let nested_text = walk.read(&path, container, line)?;
    let nested = parse::parse_cancellable(&nested_text, &walk.budget.cancel).map_err(|error| {
        if walk.budget.cancel.is_cancelled() {
            IdeError::cancelled()
        } else {
            fail(format!("{}: {}", label(&path, root), error.message))
        }
    })?;
    // Otherwise the nested run validates these imports when it expands.
    if !nested.entries.iter().any(|entry| matches!(entry, Entry::Run(_))) {
        walk.budget.temporary(|| load_imports(&nested, &path, None, walk).map(drop))?;
    }
    // Reading the file pays for the first step. Further copies also consume the budget.
    let mut copy_bytes = 0;
    walk.stack.push(path.clone());
    let mut steps = Vec::new();
    for entry in &nested.entries {
        match entry {
            Entry::Request(request) => {
                walk.count(copy_bytes + size_of_overrides(&overrides), container, line)?;
                copy_bytes = nested_text.len();
                steps.push(RunStep {
                    file: path.clone().into(),
                    text: nested_text.clone(),
                    index: request.block.index,
                    overrides: overrides.clone(),
                });
            }
            Entry::Run(run) => {
                steps.extend(expand_directive(&nested, &nested_text, &path, run, depth + 1, &overrides, walk)?);
            }
        }
    }
    if copy_bytes == 0 {
        walk.budget.release(nested_text.len());
    }
    walk.budget.release(size_of_overrides(&overrides));
    walk.stack.pop();
    walk.chain.pop();
    Ok(steps)
}

fn resolve_name<'a>(
    name: &str,
    container: &'a Path,
    text: &'a str,
    imports: &'a [Loaded],
    walk: &Expand<'_>,
    line: u32,
) -> IdeResult<Hit<'a>> {
    let root = walk.root;
    let mut hits = Vec::new();
    let sources = std::iter::once((container, text)).chain(imports.iter().map(|i| (i.path.as_path(), i.text.as_str())));
    for (file, text) in sources {
        collect_hits(file, text, name, &mut hits, &walk.budget.cancel).map_err(|error| {
            if walk.budget.cancel.is_cancelled() {
                IdeError::cancelled()
            } else {
                at(format!("{}: {}", label(file, root), error.message), container, root, line)
            }
        })?;
    }
    if hits.len() > 1 {
        let list =
            hits.iter().map(|hit| format!("{}:{}", label(hit.file, root), hit.line + 1)).collect::<Vec<_>>().join(", ");
        return Err(at(format!("request `{name}` is ambiguous: {list}"), container, root, line));
    }
    hits.pop().ok_or_else(|| at(format!("request `{name}` was not found"), container, root, line))
}

/// Borrows the file text: copying it per match would multiply it by the number of matches.
struct Hit<'a> {
    file: &'a Path,
    text: &'a str,
    index: u32,
    line: u32,
}

fn collect_hits<'a>(
    file: &'a Path,
    text: &'a str,
    name: &str,
    hits: &mut Vec<Hit<'a>>,
    cancel: &CancellationToken,
) -> IdeResult<()> {
    let parsed = parse::parse_cancellable(text, cancel)?;
    for entry in parsed.entries {
        if hits.len() >= MAX_LISTED_HITS {
            break;
        }
        let Entry::Request(request) = entry else { continue };
        if request.block.name.as_deref() == Some(name) {
            hits.push(Hit { file, text, index: request.block.index, line: request.block.line });
        }
    }
    Ok(())
}

fn load_imports(
    parsed: &HttpFile,
    container: &Path,
    run_line: Option<u32>,
    walk: &Expand<'_>,
) -> IdeResult<Vec<Loaded>> {
    let root = walk.root;
    if let Some(import) = parsed.misplaced_imports.first() {
        return Err(import_placement(import, container, root));
    }
    let mut seen = HashSet::new();
    let mut loaded = Vec::new();

    for import in &parsed.imports {
        walk.budget.check()?;
        let fail = |message: String| at(message, container, root, import.line);
        let path = resolve_path(&import.path, container, root).map_err(fail)?;
        if !seen.insert(path.clone()) {
            continue;
        }
        let text = walk.read(&path, container, run_line.unwrap_or(import.line))?;
        loaded.push(Loaded { path, text });
    }
    Ok(loaded)
}

fn import_placement(import: &Import, container: &Path, root: &Path) -> IdeError {
    at("import must be at the top of the file, before the first ###", container, root, import.line)
}

/// Lexical check, then existence, then the symlink-resolved path, which is both the one
/// checked against the project and the one the caller reads.
fn resolve_path(written: &str, container: &Path, root: &Path) -> Result<PathBuf, String> {
    if written.contains("{{") {
        return Err(format!("`{written}` is not supported in an import or run path"));
    }
    let outside = || format!("`{written}` is outside the project");
    let base = container.parent().unwrap_or(container);
    let lexical = lexical_normalize(&base.join(written));
    if !lexical.starts_with(lexical_normalize(root)) {
        return Err(outside());
    }
    if !lexical.is_file() {
        return Err(format!("file `{written}` not found"));
    }
    let resolved = std::fs::canonicalize(&lexical).map_err(|_| format!("file `{written}` not found"))?;
    if !resolved.starts_with(root) {
        return Err(outside());
    }
    Ok(resolved)
}

fn lexical_normalize(path: &Path) -> PathBuf {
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

/// Outer names win. Names only the inner list has are kept, after the outer ones.
fn merge_overrides(outer: &[(String, String)], inner: &[(String, String)]) -> Vec<(String, String)> {
    let mut merged = outer.to_vec();
    let mut seen: HashSet<_> = outer.iter().map(|(key, _)| key).collect();
    for (name, value) in inner {
        if seen.insert(name) {
            merged.push((name.clone(), value.clone()));
        }
    }
    merged
}
