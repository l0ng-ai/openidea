//! Messages of Android builds (Android Gradle plugin 8 and 9) besides the compilers': AAPT2, the
//! resource and manifest mergers, AIDL, KSP, R8 and D8. [`Output`] reads them from Gradle's output;
//! [`AndroidSources`] finds the file to fix: the source of a merged resource, the Kotlin file of a
//! KAPT stub, or the module's build script when there is no file.

use super::parse::{ColUnit, RawMessage, javac_message, kotlin_line, path_line_col};
use crate::gradle::{BUILD_FILES, ReportedProject};
use ide_core::Severity;
use serde_json::Value;
use std::path::{Path, PathBuf};

// ---------------------------------------------------------------- reading the output

/// What earlier lines of the output say about the next ones.
#[derive(Default)]
pub(super) struct Output {
    /// Inside a `* What went wrong:` section: its task, once named.
    failed: Option<Option<String>>,
    /// The file R8's `Missing classes detected` names; the classes follow, one per line.
    missing_rules: Option<String>,
    /// A resource file that could not be compiled; the reason is on the next line.
    broken_resource: Option<RawMessage>,
}

/// Where a resource file's compilation failed, as Gradle prints it under `* What went wrong:`:
/// `Failed to compile resource file: /p/a.xml: . Cause: …ParseError at [row,col]:[3,11]`.
fn broken_resource(line: &str) -> Option<RawMessage> {
    let (_, rest) = line.split_once("Failed to compile resource file: ")?;
    let (path, cause) = rest.split_once(": . Cause: ")?;
    let (_, at) = cause.split_once("ParseError at [row,col]:[")?;
    let (line, col) = at.split_once(']')?.0.split_once(',')?;
    let text = "The resource file cannot be compiled";
    let line = line.parse().ok().filter(|l| *l > 0)?;
    Some(RawMessage::new(Severity::Error, text, ColUnit::Char).at(path, line, col.parse().ok().filter(|c| *c > 0)))
}

impl Output {
    /// The message still waiting for its reason when the output ends.
    pub(super) fn finish(&mut self) -> Option<RawMessage> {
        self.broken_resource.take()
    }

    /// The complete messages of `line`; `None` leaves it to [`compiler_line`].
    pub(super) fn feed(&mut self, line: &str) -> Option<Vec<RawMessage>> {
        // On the other stream, at any point.
        if line.starts_with("> Task ") {
            return Some(Vec::new());
        }
        if let Some(mut broken) = self.broken_resource.take() {
            if let Some(reason) = line.trim_start().strip_prefix("Message: ") {
                broken.text = reason.strip_suffix("). Check logs for more details.").unwrap_or(reason).to_owned();
                return Some(vec![broken]);
            }
            let mut messages = vec![broken];
            messages.extend(self.feed(line).unwrap_or_default());
            return Some(messages);
        }
        if line == "* What went wrong:" {
            self.failed = Some(None);
            return Some(Vec::new());
        }
        if line.starts_with("* ") || line.starts_with("BUILD FAILED") {
            self.failed = None;
            return Some(Vec::new());
        }
        if let Some(task) = &mut self.failed
            && let Some(rest) = line.strip_prefix("Execution failed for task '")
        {
            *task = rest.split('\'').next().map(str::to_owned);
            return Some(Vec::new());
        }
        // The report's own lines are indented or quoted (`> …`); a line that is neither is a tool's,
        // still arriving on the other stream.
        if let Some(task) = &self.failed
            && line.starts_with([' ', '\t', '>'])
        {
            if let Some(mut broken) = broken_resource(line) {
                broken.origin.clone_from(task);
                self.broken_resource = Some(broken);
                return Some(Vec::new());
            }
            // `   > Android resource linking failed`, then its messages indented below.
            let mut messages = failure_line(line.trim_start_matches([' ', '\t', '>']));
            for m in &mut messages {
                m.origin.clone_from(task);
            }
            return Some(messages);
        }
        let (severity, rest) = severity_prefix(line)?;
        if rest.starts_with("Missing classes detected while running R8") {
            self.missing_rules =
                rest.rsplit_once(" generated in ").map(|(_, p)| p.trim_end().trim_end_matches('.').to_owned());
            return Some(Vec::new());
        }
        let mut messages = tool_message(severity, rest);
        if rest.starts_with("R8: Missing class ") {
            for m in &mut messages {
                m.origin.clone_from(&self.missing_rules);
            }
        } else {
            self.missing_rules = None;
        }
        Some(messages)
    }
}

/// `ERROR: …` / `WARNING: …`, as the Android Gradle plugin prints its tools' messages.
fn severity_prefix(line: &str) -> Option<(Severity, &str)> {
    line.strip_prefix("ERROR: ")
        .map(|r| (Severity::Error, r))
        .or_else(|| line.strip_prefix("WARNING: ").map(|r| (Severity::Warning, r)))
}

/// Whether `line` begins a message or Gradle's failure report, rather than continuing a message.
pub(super) fn starts_message(line: &str) -> bool {
    severity_prefix(line).is_some()
        || line.starts_with("FAILURE: ")
        || line.starts_with("* What went wrong:")
        || compiler_line(line).is_some()
}

/// `/p` or `C:\p`.
fn is_absolute(path: &str) -> bool {
    let b = path.as_bytes();
    path.starts_with('/')
        || b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// A resource named relative to its source set, `com.example.app-main-9:/layout/a.xml`, as
/// (`com.example.app-main-9`, `layout/a.xml`). An incremental merge takes the name for a relative
/// path, and logs it in the folder the Gradle daemon runs in:
/// `/home/me/.gradle/daemon/8.14.3/com.example.app-main-9:/layout/a.xml`.
fn source_set_path(path: &str) -> Option<(&str, &str)> {
    let (id, rel) = path.rsplit_once(":/")?;
    let id = id.rsplit(['/', '\\']).next()?;
    (id.len() > 1 && !id.contains(' ') && id.contains('-')).then_some((id, rel))
}

/// A message at `location`: a path, with or without `:7`, `:7:19`, `:5:9-35`, `:4:5-16:19` or
/// AIDL's `:6.1-8` after it.
fn located(severity: Severity, location: &str, text: &str) -> RawMessage {
    let mut m = RawMessage::new(severity, text, ColUnit::Char);
    let tail = location.trim_end_matches(|c: char| c.is_ascii_digit() || matches!(c, ':' | '.' | '-')).len();
    let Some(colon) = location[tail..].find(':').map(|i| tail + i) else {
        m.path = Some(location.to_owned());
        return m;
    };
    m.path = Some(location[..colon].to_owned());
    let pos = |s: &str| {
        let mut n = s.split([':', '.']).map(|n| n.parse::<u32>().ok().filter(|n| *n > 0));
        (n.next().flatten(), n.next().flatten())
    };
    let (start, end) = match location[colon + 1..].split_once('-') {
        Some((start, end)) => (start, Some(end)),
        None => (&location[colon + 1..], None),
    };
    (m.line, m.col) = pos(start);
    // An end on another line spans a whole element: its start is enough.
    if let Some(end) = end.filter(|e| !e.contains(':')).and_then(|e| pos(e).0)
        && m.col.is_some()
    {
        (m.end_line, m.end_col) = (m.line, Some(end));
    }
    m
}

/// What follows `ERROR: ` or `WARNING: `.
fn tool_message(severity: Severity, rest: &str) -> Vec<RawMessage> {
    for tool in ["R8: ", "D8: "] {
        if let Some(text) = rest.strip_prefix(tool) {
            return vec![RawMessage::new(severity, text.trim(), ColUnit::Char)];
        }
    }
    let found = [": AAPT: error: ", ": AAPT: warn: ", ": Resource and asset merger: ", ": R8: ", ": D8: "]
        .iter()
        .filter_map(|tool| rest.split_once(tool).map(|(location, text)| (location, *tool, text.trim())))
        .min_by_key(|(location, ..)| location.len());
    if let Some((location, tool, text)) = found {
        // `[string/a] /p/a.xml [string/a] /p/b.xml`
        if location.starts_with('[') {
            return location
                .split('[')
                .filter_map(|part| part.split_once("] "))
                .map(|(resource, path)| located(severity, path.trim(), &format!("{text}: {resource}")))
                .collect();
        }
        if !is_absolute(location) && source_set_path(location).is_none() {
            return Vec::new();
        }
        let mut m = located(severity, location, text);
        // R8 and D8 name compiled files: the module's build script is what can be changed.
        let compiled = |p: &str| [".dex", ".jar", ".class", ".aar"].iter().any(|ext| p.ends_with(ext));
        if tool.contains("8: ") && m.path.as_deref().is_some_and(compiled) {
            m.origin = m.path.take();
        }
        return vec![m];
    }
    // AIDL: `/p/IService.aidl:6.1-8: syntax error`.
    if let Some((path, after)) = rest.split_once(".aidl:")
        && is_absolute(path)
        && let Some((pos, text)) = after.split_once(": ")
    {
        return vec![located(severity, &format!("{path}.aidl:{pos}"), text.trim())];
    }
    Vec::new()
}

/// A line under `* What went wrong:`, without its indentation.
fn failure_line(line: &str) -> Vec<RawMessage> {
    if let Some((severity, rest)) = severity_prefix(line) {
        return tool_message(severity, rest);
    }
    // AAPT2 when linking: `com.example.app-main-9:/layout/a.xml:7: error: resource string/x not found.`
    if let Some((location, text)) = line.split_once(": error: ")
        && source_set_path(location).is_some()
    {
        return vec![located(Severity::Error, location, text.trim())];
    }
    let unlocated = match line.strip_prefix("error: ") {
        Some(text) => (!text.starts_with("failed linking")).then_some(text),
        None => line.starts_with("Duplicate class ").then_some(line),
    };
    if let Some(text) = unlocated {
        return vec![RawMessage::new(Severity::Error, text.trim(), ColUnit::Char)];
    }
    // A manifest that isn't well-formed; the merger doesn't say where.
    if let Some((_, path)) = line.split_once("MergeFailureException: Error parsing ") {
        return vec![located(Severity::Error, path.trim(), "The manifest cannot be parsed")];
    }
    Vec::new()
}

/// javac, Kotlin and KSP lines, and the first line of a manifest merger message (its text follows,
/// indented): unlike the plain Gradle format, paths may contain spaces.
pub(super) fn compiler_line(line: &str) -> Option<RawMessage> {
    let manifest = |word: &str, severity| {
        let location = line.strip_suffix(word)?;
        let m = located(severity, location, "");
        (is_absolute(location) && m.path.as_ref()?.ends_with(".xml")).then_some(m)
    };
    if let Some(m) = manifest(" Error:", Severity::Error).or_else(|| manifest(" Warning:", Severity::Warning)) {
        return Some(m);
    }
    let ksp = [("e: [ksp] ", Severity::Error), ("w: [ksp] ", Severity::Warning)]
        .into_iter()
        .find_map(|(prefix, severity)| Some((severity, line.strip_prefix(prefix)?)));
    if let Some((severity, rest)) = ksp {
        return match path_line_col(rest).filter(|(path, ..)| is_absolute(path)) {
            Some((path, ln, col, text)) => {
                Some(RawMessage::new(severity, text.trim_start_matches(':').trim(), ColUnit::Char).at(path, ln, col))
            }
            None => Some(RawMessage::new(severity, rest.trim(), ColUnit::Char)),
        };
    }
    kotlin_line(line).or_else(|| {
        let (path, ln, col, rest) = path_line_col(line)?;
        is_absolute(path).then(|| javac_message(path, ln, col, rest))?
    })
}

/// A manifest merger message that only repeats that the ones before it failed the merge.
pub(super) fn is_noise(m: &RawMessage) -> bool {
    m.text.is_empty() || m.text == "Validation failed, exiting"
}

// ---------------------------------------------------------------- finding the source

#[derive(Clone, Debug, PartialEq)]
struct Module {
    /// `:app`.
    path: String,
    dir: PathBuf,
    build_dir: PathBuf,
    /// Source sets and their resource folders.
    res: Vec<(String, Vec<PathBuf>)>,
    /// Build variants, as folders (`freeDebug`) and tasks (`mergeFreeDebugResources`) name them.
    variants: Vec<String>,
}

/// The Android modules a Gradle build compiles, from the last sync.
#[derive(Clone, Debug, PartialEq)]
pub struct AndroidSources {
    /// The folder Gradle runs in.
    dir: PathBuf,
    modules: Vec<Module>,
}

/// The build script of the project in `dir`, if it has one.
fn build_file(dir: &Path) -> Option<PathBuf> {
    BUILD_FILES.iter().map(|name| dir.join(name)).find(|p| p.is_file())
}

/// `name` is a task that writes merged resources: `mergeFreeDebugResources`, `packageDebugResources`.
fn resource_task(name: &str) -> Option<String> {
    let variant = name.strip_prefix("merge").or_else(|| name.strip_prefix("package"))?.strip_suffix("Resources")?;
    let mut chars = variant.chars();
    Some(chars.next()?.to_lowercase().chain(chars).collect())
}

/// The 1-based line of `path` with `needle`, when exactly one has it.
fn only_line_with(path: &Path, needle: &str) -> Option<u32> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut lines = text.lines().enumerate().filter(|(_, l)| l.contains(needle));
    let (line, _) = lines.next()?;
    lines.next().is_none().then(|| u32::try_from(line + 1).ok())?
}

/// The entry of a merge log whose `key` is the merged file `rel`. Of two, the one in the daemon's
/// folder ([`source_set_path`]) is left over from an earlier merge.
fn logged<'a>(entries: &'a [Value], key: &str, rel: &str) -> Option<&'a Value> {
    let mut found = entries.iter().filter_map(|entry| {
        let file = entry[key].as_str()?;
        let same = match source_set_path(file) {
            Some((_, r)) => r == rel,
            None => file.replace('\\', "/").ends_with(&format!("/{rel}")),
        };
        same.then_some((is_absolute(file) && source_set_path(file).is_some(), entry))
    });
    let first = found.next()?;
    if !first.0 {
        return Some(first.1);
    }
    Some(found.find(|(stale, _)| !stale).unwrap_or(first).1)
}

impl Module {
    /// The files `rel` of a source set (`main`), or of all of them.
    fn sources(&self, set: Option<&str>, rel: &str) -> Vec<PathBuf> {
        self.res
            .iter()
            .filter(|(name, _)| set.is_none_or(|s| s == name))
            .flat_map(|(_, dirs)| dirs.iter().map(|d| d.join(rel)))
            .filter(|p| p.is_file())
            .collect()
    }

    /// The log the resource merger keeps of where each merged resource came from.
    fn blame(&self, task: &str, kind: &str, folder: &str) -> Option<Value> {
        let file = self
            .build_dir
            .join("intermediates/merged_res_blame_folder")
            .join(resource_task(task)?)
            .join(task)
            .join("out")
            .join(kind)
            .join(format!("{folder}.json"));
        serde_json::from_slice(&std::fs::read(file).ok()?).ok()
    }

    /// The source of line `line` of `rel` (`values/values.xml`) as `task` merged it: the path the
    /// log has, and its line there.
    fn merged_value(&self, task: &str, rel: &str, line: u32) -> Option<(String, Option<u32>)> {
        let blame = self.blame(task, "multi-v2", rel.split_once('/')?.0)?;
        let logs = blame["logs"].as_array()?;
        let log = logged(logs, "outputFile", rel)?;
        let lines = |range: &Value, key: &str| -> Vec<i64> {
            range[key].as_str().unwrap_or_default().split(',').filter_map(|n| n.parse().ok()).collect()
        };
        let at = i64::from(line) - 1;
        for entry in log["map"].as_array()? {
            let (from, to) = (&entry["from"], &entry["to"]);
            // Without `to`, the resource kept its place.
            let to = if to.is_null() { from } else { to };
            let (starts, ends, sources) = (lines(to, "startLines"), lines(to, "endLines"), lines(from, "startLines"));
            for (i, start) in starts.iter().enumerate() {
                if (*start..=*ends.get(i).unwrap_or(start)).contains(&at) {
                    // -1: an incremental merge, which didn't read the source again.
                    let line = sources.get(i).filter(|l| **l >= 0).and_then(|l| u32::try_from(l + at - start + 1).ok());
                    return Some((entry["source"].as_str()?.to_owned(), line));
                }
            }
        }
        None
    }

    /// The text of line `line` of the merged file, to look for it in its source.
    fn merged_text(&self, task: &str, rel: &str, line: u32) -> Option<String> {
        let dir = self.build_dir.join("intermediates/incremental").join(resource_task(task)?).join(task);
        let text = std::fs::read_to_string(dir.join("merged.dir").join(rel)).ok()?;
        text.lines().nth(line as usize - 1).map(|l| l.trim().to_owned()).filter(|l| !l.is_empty())
    }

    /// [`Module::merged_value`] without a log, which packaging a library's resources doesn't
    /// always write: the only source line that reads the same.
    fn value_source(&self, task: &str, rel: &str, line: u32) -> Option<(PathBuf, u32)> {
        let text = self.merged_text(task, rel, line)?;
        let folder = rel.split_once('/')?.0;
        let files = self.res.iter().flat_map(|(_, dirs)| dirs).filter_map(|d| std::fs::read_dir(d.join(folder)).ok());
        let mut found = files.flatten().flatten().filter_map(|f| Some((f.path(), only_line_with(&f.path(), &text)?)));
        let first = found.next()?;
        found.next().is_none().then_some(first)
    }
}

impl AndroidSources {
    /// The Android modules among `reported`, the projects of the Gradle build in `dir`; `None`
    /// without any.
    pub fn new<'a>(dir: &Path, reported: impl IntoIterator<Item = &'a ReportedProject>) -> Option<Self> {
        // The sync reports canonical folders.
        let canonical = ide_core::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        let modules: Vec<Module> = reported
            .into_iter()
            .filter_map(|p| {
                let android = p.android.as_ref()?;
                let folder = PathBuf::from(&p.dir);
                let sets = &android.source_sets;
                Some(Module {
                    path: p.path.clone(),
                    build_dir: p.build_dir.as_ref().map_or_else(|| folder.join("build"), PathBuf::from),
                    res: sets.iter().map(|s| (s.name.clone(), s.res.iter().map(PathBuf::from).collect())).collect(),
                    variants: android.variants().into_iter().map(|v| v.name).collect(),
                    dir: folder,
                })
            })
            .collect();
        (!modules.is_empty()).then_some(AndroidSources { dir: canonical, modules })
    }

    /// The Android modules a Gradle command in `dir` builds, of the linked `builds` of `root`: those
    /// of the build `dir` belongs to. `dir` may also be above the builds, or `any` of them may be
    /// meant (an Android App configuration names its module, not its folder).
    pub fn of_run(root: &Path, dir: &Path, builds: &[crate::ReportedBuild], any: bool) -> Option<Self> {
        let canonical = |p: PathBuf| ide_core::canonicalize(&p).unwrap_or(p);
        let run_dir = canonical(dir.to_path_buf());
        let depth = |folder: &Path| run_dir.starts_with(folder).then(|| folder.components().count());
        let owner = builds
            .iter()
            .filter_map(|b| {
                let projects = b.projects.iter().filter_map(|p| depth(Path::new(&p.dir)));
                Some((projects.chain(depth(&canonical(root.join(&b.dir)))).max()?, b))
            })
            .max_by_key(|(depth, _)| *depth);
        match owner {
            Some((_, b)) if !any => Self::new(&root.join(&b.dir), b.projects.iter()),
            _ => Self::new(dir, builds.iter().flat_map(|b| b.projects.iter())),
        }
    }

    /// `text` to compare messages by: variants that fail alike differ in the folders their variant
    /// and its tasks have in a module's build folder. The module and the file name stay.
    pub(super) fn without_variants(&self, text: &str) -> String {
        // Tools may print either separator on Windows.
        let mut out = text.replace('\\', "/");
        for m in &self.modules {
            let mut variants: Vec<&String> = m.variants.iter().filter(|v| !v.is_empty()).collect();
            variants.sort_by_key(|v| std::cmp::Reverse(v.len()));
            let mut rest = std::mem::take(&mut out);
            let build_dir = m.build_dir.to_string_lossy().replace('\\', "/");
            while let Some(at) = rest.find(&build_dir) {
                let tail = rest.split_off(at + build_dir.len());
                out.push_str(&rest);
                let end = tail.find([' ', ',', '\n']).unwrap_or(tail.len());
                for part in tail[..end].split_inclusive('/') {
                    let Some(folder) = part.strip_suffix('/') else {
                        out.push_str(part);
                        continue;
                    };
                    let task = |v: &&&String| folder.contains(&crate::android::cap(v));
                    match variants.iter().find(|v| **v == folder) {
                        Some(_) => out.push('*'),
                        // `dexBuilderFreeRelease`, `processDebugManifest`
                        None => match variants.iter().find(task) {
                            Some(v) => out.push_str(&folder.replace(&crate::android::cap(v), "*")),
                            None => out.push_str(folder),
                        },
                    }
                    out.push('/');
                }
                rest = tail[end..].to_owned();
            }
            out.push_str(&rest);
        }
        out
    }

    /// The build script for a message no module can be named for.
    pub fn root_build_file(&self) -> PathBuf {
        build_file(&self.dir)
            .or_else(|| self.modules.iter().find_map(|m| build_file(&m.dir)))
            .unwrap_or_else(|| self.dir.join(BUILD_FILES[0]))
    }

    /// The module of a Gradle task (`:app:mergeDebugResources`) or of a file in it.
    fn module(&self, origin: &str) -> Option<&Module> {
        if let Some((path, _)) = origin.strip_prefix(':').and_then(|_| origin.rsplit_once(':')) {
            let path = if path.is_empty() { ":" } else { path };
            return self.modules.iter().find(|m| m.path == path);
        }
        let file = Path::new(origin);
        self.modules
            .iter()
            .filter(|m| file.starts_with(&m.dir) || file.starts_with(&m.build_dir))
            .max_by_key(|m| m.dir.components().count())
    }

    /// Points `raw` at the file to fix. Nothing is made up: a path with no source found stays as
    /// printed, and a message without a file goes to the module's build script without a line.
    pub(super) fn place(&self, raw: &mut RawMessage) {
        // Every variant prints its own application id: `string/x (aka com.example.debug:string/x)`.
        while let Some(start) = raw.text.find(" (aka ")
            && let Some(len) = raw.text[start..].find(')')
        {
            raw.text.replace_range(start..=start + len, "");
        }
        if let Some(path) = raw.path.clone() {
            self.place_file(raw, &path, 0);
            if let Some((id, _)) = raw.path.as_deref().and_then(source_set_path) {
                // Still not a path on disk: name what was printed, in the module's build script.
                raw.text = format!("{id}: {}", raw.text);
                (raw.path, raw.line, raw.col, raw.end_line, raw.end_col) = (None, None, None, None, None);
            }
        }
        if raw.path.is_none() {
            let module = raw.origin.as_deref().and_then(|o| self.module(o));
            let file = module.and_then(|m| build_file(&m.dir)).unwrap_or_else(|| self.root_build_file());
            raw.path = Some(file.to_string_lossy().into_owned());
        }
        // Duplicate values: each file declares the resource by name.
        if raw.line.is_none()
            && let Some((_, name)) =
                raw.text.strip_prefix("Duplicate resources: ").and_then(|resource| resource.split_once('/'))
        {
            raw.line = raw.path.as_deref().and_then(|p| only_line_with(Path::new(p), &format!("name=\"{name}\"")));
        }
        // AAPT2 and KSP give no column: mark the text of the line, not its indentation.
        if raw.col.is_none()
            && let (Some(path), Some(line)) = (&raw.path, raw.line)
            && let Some(text) =
                std::fs::read_to_string(path).ok().and_then(|t| t.lines().nth(line as usize - 1).map(str::to_owned))
            && !text.trim().is_empty()
        {
            let col = |text: &str| u32::try_from(text.chars().count() + 1).ok();
            raw.unit = ColUnit::Char;
            raw.col = col(&text[..text.len() - text.trim_start().len()]);
            (raw.end_line, raw.end_col) = (Some(line), col(text.trim_end()));
        }
    }

    fn place_file(&self, raw: &mut RawMessage, path: &str, depth: u8) {
        let (module, task, rel, set) = if let Some((id, rel)) = source_set_path(path) {
            let Some(module) = raw.origin.as_deref().and_then(|o| self.module(o)).or(self.modules.first()) else {
                return;
            };
            // `com.example.app-mergeDebugResources-2`: module, source set or task, number.
            let set = id.rsplit_once('-').map_or(id, |(id, _)| id);
            let set = set.rsplit_once('-').map_or(set, |(_, set)| set);
            (module, resource_task(set).map(|_| set.to_owned()), rel.to_owned(), Some(set.to_owned()))
        } else {
            let file = Path::new(path);
            let Some(module) = self.modules.iter().find(|m| file.starts_with(&m.build_dir)) else { return };
            if file.starts_with(module.build_dir.join("tmp/kapt3/stubs")) {
                if let Some((source, line, col)) = raw.line.and_then(|line| stub_source(file, line)) {
                    raw.path = Some(source);
                    (raw.line, raw.col, raw.unit) = (Some(line), Some(col), ColUnit::Utf16);
                    (raw.end_line, raw.end_col) = (None, None);
                }
                return;
            }
            // `…/mergeDebugResources/layout/a.xml`, `…/packageDebugResources/merged.dir/values/values.xml`
            let parts: Vec<String> = file.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
            let Some(at) = parts.iter().rposition(|p| resource_task(p).is_some()) else { return };
            let skip = 1 + usize::from(parts.get(at + 1).is_some_and(|p| p.ends_with(".dir")));
            (module, Some(parts[at].clone()), parts[at + skip..].join("/"), None)
        };
        let in_values = rel.starts_with("values");
        if let Some(task) = &task {
            if in_values {
                let Some(line) = raw.line else { return };
                if let Some((source, source_line)) = module.merged_value(task, &rel, line) {
                    let text = module.merged_text(task, &rel, line);
                    raw.line = source_line.or_else(|| text.and_then(|text| only_line_with(Path::new(&source), &text)));
                    (raw.col, raw.end_line, raw.end_col) = (None, None, None);
                    raw.path = Some(source.clone());
                    // A library's values, merged before.
                    if depth < 3 && raw.line.is_some() {
                        self.place_file(raw, &source, depth + 1);
                    }
                } else if let Some((source, line)) = module.value_source(task, &rel, line) {
                    raw.path = Some(source.to_string_lossy().into_owned());
                    (raw.line, raw.col, raw.end_line, raw.end_col) = (Some(line), None, None, None);
                }
                return;
            }
            let folder = rel.split_once('/').map_or("", |(folder, _)| folder);
            let source = module
                .blame(task, "single", folder)
                .and_then(|log| logged(log.as_array()?, "merged", &rel)?["source"].as_str().map(str::to_owned));
            if let Some(source) = source.filter(|_| depth < 3) {
                let on_disk = source_set_path(&source).is_none();
                if on_disk {
                    raw.path = Some(source.clone());
                }
                let before = raw.path.clone();
                self.place_file(raw, &source, depth + 1);
                if on_disk || raw.path != before {
                    return;
                }
            }
        }
        if in_values && set.is_none() {
            return;
        }
        // Files besides values are copied as they are: the same line in the source. Of several
        // source sets or modules that have the file, only the named one is certain.
        let source = module.sources(set.as_deref(), &rel).into_iter().next().filter(|_| set.is_some()).or_else(|| {
            if in_values {
                return None;
            }
            // Packaging takes a library's own resources, merging those of its dependencies too.
            let own = task.as_ref().is_some_and(|t| t.starts_with("package"));
            let modules = self.modules.iter().filter(|m| !own || m.path == module.path);
            let mut found = modules.flat_map(|m| m.sources(None, &rel));
            let first = found.next()?;
            found.next().is_none().then_some(first)
        });
        if let Some(source) = source {
            raw.path = Some(source.to_string_lossy().into_owned());
        }
    }
}

// ---------------------------------------------------------------- KAPT stubs

/// Where the declaration at line `line` (1-based) of a KAPT stub is in Kotlin: the file and the
/// 1-based line and UTF-16 column. KAPT writes the positions next to the stub, in
/// `NoteDao.kapt_metadata`.
fn stub_source(stub: &Path, line: u32) -> Option<(String, u32, u32)> {
    let java = std::fs::read_to_string(stub).ok()?;
    let positions = stub_positions(&std::fs::read(stub.with_extension("kapt_metadata")).ok()?)?;
    // The declaration at the line, or the one its annotation belongs to.
    let declaration = java
        .lines()
        .skip(line as usize - 1)
        .map(str::trim)
        .find(|l| !l.is_empty() && !(l.starts_with('@') && l.ends_with(')')))?;
    let head = declaration.split(['(', '=', ';', '{']).next()?.trim();
    let name = head.rsplit(char::is_whitespace).next()?;
    let method = declaration[head.len()..].trim_start().starts_with('(');
    let member = positions.iter().filter(|p| {
        p.key.split_once('#').is_some_and(|(_, m)| if method { m.split('(').next() == Some(name) } else { m == name })
    });
    let mut member = member.collect::<Vec<_>>();
    // An overload, a type, or a member KAPT has no position of: the class of the stub.
    if member.len() != 1 {
        member = positions.iter().filter(|p| !p.key.contains('#')).collect();
        let class = stub.file_stem()?.to_str()?;
        member.sort_by_key(|p| !p.key.ends_with(&format!("/{class}")) && p.key != class);
    }
    let found = member.first()?;
    if !is_absolute(&found.path) {
        return None;
    }
    // The compiler counts UTF-16 units with `\r\n` as one character.
    let text = std::fs::read_to_string(&found.path).ok()?.replace("\r\n", "\n");
    let before: Vec<u16> = text.encode_utf16().take(found.offset as usize).collect();
    let newline = u16::from(b'\n');
    let col = before.iter().rev().take_while(|c| **c != newline).count();
    let line = before.iter().filter(|c| **c == newline).count();
    Some((found.path.clone(), u32::try_from(line + 1).ok()?, u32::try_from(col + 1).ok()?))
}

struct StubPosition {
    /// `com/example/NoteDao`, `com/example/NoteDao#all()Ljava/util/List;`.
    key: String,
    path: String,
    offset: u32,
}

/// The positions in a `.kapt_metadata` file, a Java object stream of plain data: the version, the
/// count, then key, path, whether the path is relative, and offset of each.
fn stub_positions(bytes: &[u8]) -> Option<Vec<StubPosition>> {
    let mut rest = bytes.strip_prefix(&[0xac, 0xed, 0, 5])?;
    let mut data = Vec::new();
    // Block data: `w` and a byte length, or `z` and an int length.
    while let Some((&tag, after)) = rest.split_first() {
        let (len, after) = match tag {
            0x77 => (usize::from(*after.first()?), after.get(1..)?),
            0x7a => (u32::from_be_bytes(*after.first_chunk()?) as usize, after.get(4..)?),
            _ => return None,
        };
        data.extend_from_slice(after.get(..len)?);
        rest = &after[len..];
    }
    struct Reader<'a>(&'a [u8]);
    impl<'a> Reader<'a> {
        fn take(&mut self, n: usize) -> Option<&'a [u8]> {
            let (head, tail) = self.0.split_at_checked(n)?;
            self.0 = tail;
            Some(head)
        }
        fn int(&mut self) -> Option<u32> {
            Some(u32::from_be_bytes(self.take(4)?.try_into().ok()?))
        }
        fn utf(&mut self) -> Option<String> {
            let len = u16::from_be_bytes(self.take(2)?.try_into().ok()?);
            String::from_utf8(self.take(usize::from(len))?.to_vec()).ok()
        }
    }
    let mut r = Reader(&data);
    if r.int()? != 1 {
        return None;
    }
    let count = r.int()?;
    (0..count)
        .map(|_| {
            let (key, path) = (r.utf()?, r.utf()?);
            r.take(1)?;
            Some(StubPosition { key, path, offset: r.int()? })
        })
        .collect()
}

#[cfg(test)]
mod tests;
