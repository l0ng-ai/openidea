//! Class-level incremental compilation (#4078 step 3). Each source set records, per class it
//! compiled, the source it came from, its supertypes, the classes its constant pool names and
//! fingerprints of its API and constants ([`super::classfile`]). A build compiles the changed
//! sources, then the sources of classes that refer to a class whose API changed (or to a
//! subclass of one), round after round until no API changes. Sets compiled against this one
//! read its log of API changes. A changed compile-time constant, which javac copies into the
//! classes that use it without a reference, recompiles the sources that mention its name.
use super::*;
use std::collections::BTreeSet;

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub(super) struct ClassRecord {
    /// The source javac compiled it from; `None` for classes an annotation processor wrote
    /// without naming an originating source.
    pub source: Option<PathBuf>,
    pub file: PathBuf,
    pub super_name: Option<String>,
    #[serde(default)]
    pub interfaces: Vec<String>,
    #[serde(default)]
    pub refs: Vec<String>,
    pub api: u64,
    /// Field name → fingerprint of the constant.
    #[serde(default)]
    pub constants: BTreeMap<String, u64>,
}

impl ClassRecord {
    pub fn new(class: classfile::ClassFile, file: PathBuf, source: Option<PathBuf>) -> (String, Self) {
        let record = ClassRecord {
            source,
            file,
            super_name: class.super_name,
            interfaces: class.interfaces,
            refs: class.refs.into_iter().collect(),
            api: class.api,
            constants: class.constants,
        };
        (class.name, record)
    }
}

/// The classes whose API one compilation of a set changed.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub(super) struct ApiChange {
    /// The set's generation before and after the compilation.
    pub since: u64,
    pub generation: u64,
    pub classes: Vec<String>,
    /// The names of the compile-time constants that changed.
    pub constants: Vec<String>,
    /// Everything counts as changed: there was nothing to compare with.
    pub all: bool,
}

/// What changed in a set since the sets compiled against it last saw it.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Changes {
    pub classes: BTreeSet<String>,
    pub constants: BTreeSet<String>,
}

/// How many compilations' API changes a set keeps for the sets compiled against it; one that
/// fell further behind compiles from scratch.
const CHANGE_LOG: usize = 64;

/// The inputs of a source set that, when changed, compile it from scratch.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub(super) struct SetStamp {
    pub options: Vec<String>,
    /// Classpath entries outside the reactor's outputs, with their stamps (folders have none).
    pub libraries: Vec<(PathBuf, Option<FileStamp>)>,
    /// The reactor outputs on the classpath, in order.
    pub reactor: Vec<PathBuf>,
    pub processor_path: Vec<(PathBuf, Option<FileStamp>)>,
    pub java_home: PathBuf,
}

#[derive(Debug, Default, Deserialize, Serialize)]
pub(super) struct SetState {
    pub stamp: SetStamp,
    /// The sources as of the last compilation.
    pub sources: BTreeMap<PathBuf, FileStamp>,
    /// Changes whenever the set's classes do.
    pub generation: u64,
    /// The generation of each reactor output it was compiled against.
    pub upstream: BTreeMap<PathBuf, u64>,
    pub classes: BTreeMap<String, ClassRecord>,
    /// Sources a failed compilation left uncompiled.
    pub dirty: BTreeSet<PathBuf>,
    pub changes: Vec<ApiChange>,
    /// Sources annotation processors wrote, and other files they wrote without an originating
    /// source (`META-INF/services`…): processors that aggregate. A generated source without a
    /// recorded origin, or a class file without a source, compiles the set from scratch.
    pub generated: Vec<PathBuf>,
    /// Generated source → the source javac names as its originating file (JDK 18+): the
    /// compilation that source changes regenerates the generated source with it.
    #[serde(default)]
    pub generated_origins: BTreeMap<PathBuf, PathBuf>,
    pub unowned: Vec<PathBuf>,
    pub success: bool,
}

impl SetState {
    /// The API and constant changes since generation `since`; `None` when unknown (the log
    /// doesn't reach back that far) or when everything counts as changed.
    pub fn changes_since(&self, since: u64) -> Option<Changes> {
        let mut changed = Changes::default();
        let mut at = since;
        while at != self.generation {
            let change = self.changes.iter().find(|c| c.since == at)?;
            if change.all {
                return None;
            }
            changed.classes.extend(change.classes.iter().cloned());
            changed.constants.extend(change.constants.iter().cloned());
            at = change.generation;
        }
        Some(changed)
    }

    pub fn log(&mut self, generation: u64, changed: Changes, all: bool) {
        self.changes.push(ApiChange {
            since: self.generation,
            generation,
            classes: changed.classes.into_iter().collect(),
            constants: changed.constants.into_iter().collect(),
            all,
        });
        if self.changes.len() > CHANGE_LOG {
            self.changes.drain(..self.changes.len() - CHANGE_LOG);
        }
        self.generation = generation;
    }
}

pub(super) fn load_state(path: &Path) -> Option<SetState> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// `seeds` and the classes of `classes` that extend or implement one of them, transitively:
/// a class that inherits a changed member changes for the classes that use it.
pub(super) fn with_subclasses(classes: &BTreeMap<String, ClassRecord>, seeds: &BTreeSet<String>) -> BTreeSet<String> {
    let mut out = seeds.clone();
    loop {
        let before = out.len();
        for (name, record) in classes {
            if !out.contains(name)
                && (record.super_name.as_ref().is_some_and(|s| out.contains(s))
                    || record.interfaces.iter().any(|i| out.contains(i)))
            {
                out.insert(name.clone());
            }
        }
        if out.len() == before {
            return out;
        }
    }
}

/// The sources of the classes that refer to one of `affected`.
pub(super) fn dependent_sources(
    classes: &BTreeMap<String, ClassRecord>,
    affected: &BTreeSet<String>,
) -> BTreeSet<PathBuf> {
    if affected.is_empty() {
        return BTreeSet::new();
    }
    classes
        .iter()
        .filter(|(name, r)| affected.contains(*name) || r.refs.iter().any(|x| affected.contains(x)))
        .filter_map(|(_, r)| r.source.clone())
        .collect()
}

/// The sources of the classes that refer to a class with the same simple name as one of
/// `added`: a new class can take a simple name over from an on-demand import.
pub(super) fn shadowed_sources(classes: &BTreeMap<String, ClassRecord>, added: &BTreeSet<String>) -> BTreeSet<PathBuf> {
    let names: BTreeSet<&str> = added.iter().map(|n| classfile::simple_name(n)).collect();
    if names.is_empty() {
        return BTreeSet::new();
    }
    classes
        .iter()
        .filter(|(name, r)| {
            !added.contains(*name)
                && r.refs.iter().any(|x| !added.contains(x) && names.contains(classfile::simple_name(x)))
        })
        .filter_map(|(_, r)| r.source.clone())
        .collect()
}

/// Whether a Java source may use one of the constants named `names`: javac leaves no trace of a
/// constant in the class, so the name in the text is what tells.
pub(super) fn mentions(source: &[u8], names: &BTreeSet<String>) -> bool {
    // UTF-16, or a name whose bytes depend on the source's encoding.
    if source.contains(&0) || names.iter().any(|n| !n.is_ascii()) {
        return true;
    }
    let unescaped = source.windows(2).any(|w| w == b"\\u").then(|| unescape(source));
    unescaped
        .as_deref()
        .unwrap_or(source)
        .split(|b| !(b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$')))
        .any(|word| !word.is_empty() && std::str::from_utf8(word).is_ok_and(|word| names.contains(word)))
}

/// `source` with its ASCII `\uXXXX` escapes (JLS §3.3) replaced.
fn unescape(source: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(source.len());
    let mut rest = source;
    while let Some((&first, after)) = rest.split_first() {
        let digits = after.iter().position(|b| *b != b'u').filter(|n| first == b'\\' && *n > 0);
        let code = digits
            .and_then(|n| after.get(n..n + 4))
            .and_then(|hex| u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok())
            .filter(u8::is_ascii);
        match (code, digits) {
            (Some(code), Some(n)) => {
                out.push(code);
                rest = &after[n + 4..];
            }
            _ => {
                out.push(first);
                rest = after;
            }
        }
    }
    out
}

/// What one round's classes changed, compared with the classes the round replaced.
#[derive(Debug, Default)]
pub(super) struct RoundDiff {
    pub api: BTreeSet<String>,
    pub added: BTreeSet<String>,
    /// The names of the constants that changed, went or came.
    pub constants: BTreeSet<String>,
}

pub(super) fn diff(old: &BTreeMap<String, ClassRecord>, new: &BTreeMap<String, ClassRecord>) -> RoundDiff {
    let mut out = RoundDiff::default();
    for (name, record) in new {
        match old.get(name) {
            Some(before) => {
                if before.api != record.api {
                    out.api.insert(name.clone());
                }
                let (a, b) = (&before.constants, &record.constants);
                let changed = a
                    .iter()
                    .filter(|(n, c)| b.get(*n) != Some(*c))
                    .chain(b.iter().filter(|(n, _)| !a.contains_key(*n)));
                out.constants.extend(changed.map(|(n, _)| n.clone()));
            }
            None => {
                out.api.insert(name.clone());
                out.added.insert(name.clone());
            }
        }
    }
    for (name, before) in old {
        if !new.contains_key(name) {
            out.api.insert(name.clone());
            out.constants.extend(before.constants.keys().cloned());
        }
    }
    out
}
