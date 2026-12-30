//! Class-level incremental compilation (#4078 step 3). Each source set records, per class it
//! compiled, the source it came from, its supertypes, the classes its constant pool names and
//! fingerprints of its API and constants ([`super::classfile`]). A build compiles the changed
//! sources, then the sources of classes that refer to a class whose API changed (or to a
//! subclass of one), round after round until no API changes. Sets compiled against this one
//! read its log of API changes. What javac resolves without leaving a reference is followed by
//! other means: a source's imports count as references (a new overload in a statically imported
//! class can win a call), and a changed compile-time constant, or a class that came or went and
//! may take over a simple name, recompiles the sources that mention its name.
//!
//! A changed library compiles a set from scratch, unless every package javac asked the class
//! path for still holds the same classes ([`SetState::lookups`]).
use super::*;
use std::collections::BTreeSet;

/// A file as a compilation left it: its stamp, and a fingerprint of its content.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub(super) struct Written {
    stamp: FileStamp,
    content: u64,
}

impl Written {
    pub fn new(path: &Path) -> Option<Self> {
        Self::of(path, &std::fs::read(path).ok()?)
    }

    pub fn of(path: &Path, content: &[u8]) -> Option<Self> {
        Some(Written { stamp: file_stamp(path)?, content: fingerprint_of(content) })
    }

    /// Whether `path` still has the content written. Another build may have written the same
    /// again: the new stamp is kept then, and `restamped` set.
    pub fn is_current(&mut self, path: &Path, restamped: &mut bool) -> bool {
        match file_stamp(path) {
            None => false,
            Some(stamp) if stamp == self.stamp => true,
            Some(_) => match Self::new(path) {
                Some(now) if now.content == self.content => {
                    *self = now;
                    *restamped = true;
                    true
                }
                _ => false,
            },
        }
    }
}

fn fingerprint_of(content: &[u8]) -> u64 {
    let hash = blake3::hash(content);
    u64::from_le_bytes(hash.as_bytes()[..8].try_into().expect("32 bytes"))
}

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
    /// `file` as javac wrote it. `None` in records of older versions.
    #[serde(default)]
    pub written: Option<Written>,
}

impl ClassRecord {
    /// The names other sources can use this class's constants and the class `name` itself by.
    pub fn source_names(&self, name: &str) -> impl Iterator<Item = String> + '_ {
        self.constants.keys().cloned().chain(source_name(name))
    }

    pub fn new(class: classfile::ClassFile, file: PathBuf, source: Option<PathBuf>) -> (String, Self) {
        let record = ClassRecord {
            source,
            file,
            super_name: class.super_name,
            interfaces: class.interfaces,
            refs: class.refs.into_iter().collect(),
            api: class.api,
            constants: class.constants,
            written: None,
        };
        (class.name, record)
    }
}

/// A non-class, non-generated-source file an annotation processor wrote from exactly one source:
/// the source it follows and the file as the processor wrote it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub(super) struct TrackedOutput {
    pub source: PathBuf,
    pub written: Written,
}

/// The classes whose API one compilation of a set changed.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub(super) struct ApiChange {
    /// The set's generation before and after the compilation.
    pub since: u64,
    pub generation: u64,
    pub classes: Vec<String>,
    /// The names whose meaning changed: compile-time constants, and classes that came or went.
    #[serde(rename = "constants")]
    pub names: Vec<String>,
    /// Everything counts as changed: there was nothing to compare with.
    pub all: bool,
}

/// What changed in a set since the sets compiled against it last saw it.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Changes {
    pub classes: BTreeSet<String>,
    pub names: BTreeSet<String>,
}

/// How many compilations' API changes a set keeps for the sets compiled against it; one that
/// fell further behind compiles from scratch.
const CHANGE_LOG: usize = 64;

/// Changes when the recorded state gains something a build relies on.
pub(super) const STATE_FORMAT: u32 = 1;

/// The inputs of a source set that, when changed, compile it from scratch.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub(super) struct SetStamp {
    #[serde(default)]
    pub format: u32,
    /// Without the class path, which `class_path` has.
    pub options: Vec<String>,
    /// The compiler's JVM options, except for its memory: processors can read them.
    #[serde(default)]
    pub jvm_args: Vec<String>,
    #[serde(default)]
    pub class_path: String,
    /// Classpath entries outside the reactor's outputs, with their stamps (folders have none).
    pub libraries: Vec<(PathBuf, Option<FileStamp>)>,
    /// Content fingerprints of the `libraries` files: a jar re-resolved with the same bytes
    /// keeps its previous stamp, so the set does not compile again.
    #[serde(default)]
    pub library_contents: BTreeMap<PathBuf, u64>,
    /// The reactor outputs on the classpath, in order.
    pub reactor: Vec<PathBuf>,
    pub processor_path: Vec<(PathBuf, Option<FileStamp>)>,
    /// Content fingerprints of the `processor_path` files, like `library_contents`.
    #[serde(default)]
    pub processor_contents: BTreeMap<PathBuf, u64>,
    pub java_home: PathBuf,
}

impl SetStamp {
    /// Whether only the libraries differ from `other`'s.
    pub fn same_but_libraries(&self, other: &SetStamp) -> bool {
        let with_libraries = SetStamp {
            class_path: other.class_path.clone(),
            libraries: other.libraries.clone(),
            library_contents: other.library_contents.clone(),
            ..self.clone()
        };
        with_libraries == *other
    }
}

/// `options` without the class path the IDE sets, and that class path. `None` when the options
/// name another one too, or a module path: javac then doesn't look where the IDE thinks.
pub(super) fn split_class_path(options: &[String]) -> Option<(Vec<String>, String)> {
    const PATHS: [&str; 10] = [
        "-classpath",
        "-cp",
        "--class-path",
        "-p",
        "--module-path",
        "-bootclasspath",
        "-Xbootclasspath",
        "-extdirs",
        "-Djava.ext.dirs",
        "--upgrade-module-path",
    ];
    let at = options.iter().position(|o| o == "-classpath").filter(|at| at + 1 < options.len())?;
    let mut rest = options.to_vec();
    let class_path = rest.remove(at + 1);
    rest.remove(at);
    let named =
        |o: &String| PATHS.iter().any(|p| o == p || o.strip_prefix(p).is_some_and(|v| v.starts_with(['=', ':', '/'])));
    (!rest.iter().any(named)).then_some((rest, class_path))
}

#[derive(Debug, Default, Deserialize, Serialize)]
pub(super) struct SetState {
    pub stamp: SetStamp,
    /// The sources as of the last compilation.
    #[serde(deserialize_with = "sorted_map")]
    pub sources: BTreeMap<PathBuf, FileStamp>,
    /// Changes whenever the set's classes do.
    pub generation: u64,
    /// The generation of each reactor output it was compiled against.
    pub upstream: BTreeMap<PathBuf, u64>,
    #[serde(deserialize_with = "sorted_map")]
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
    /// The files of `unowned` as the processors wrote them.
    #[serde(default)]
    pub unowned_written: BTreeMap<PathBuf, Written>,
    /// Files processors wrote from exactly one originating source (`META-INF/services` entries,
    /// configuration metadata…): they follow that source instead of making the set aggregate.
    #[serde(default)]
    pub tracked_outputs: BTreeMap<PathBuf, TrackedOutput>,
    /// Package → fingerprint of its classes in the libraries, for every package javac listed on
    /// the class path while compiling `classes`. `None` when that isn't all it depends on there.
    #[serde(default)]
    pub lookups: Option<BTreeMap<String, String>>,
    pub success: bool,
}

/// The part of an upstream set's [`SetState`] that the sets compiled against it read. Its classes
/// are the bulk of the file, and in a large build every set reads the states of dozens of others.
#[derive(Debug, Deserialize)]
pub(super) struct ApiLog {
    pub generation: u64,
    changes: Vec<ApiChange>,
}

impl ApiLog {
    pub fn load(path: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(path).ok()?).ok()
    }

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
            changed.names.extend(change.names.iter().cloned());
            at = change.generation;
        }
        Some(changed)
    }
}

impl SetState {
    pub fn log(&mut self, generation: u64, changed: Changes, all: bool) {
        self.changes.push(ApiChange {
            since: self.generation,
            generation,
            classes: changed.classes.into_iter().collect(),
            names: changed.names.into_iter().collect(),
            all,
        });
        if self.changes.len() > CHANGE_LOG {
            self.changes.drain(..self.changes.len() - CHANGE_LOG);
        }
        self.generation = generation;
    }
}

/// Reads a map whose entries are in order, as one is written, without looking each key's place
/// up: comparing paths is slow, and every build reads these maps.
fn sorted_map<'de, D, K, V>(deserializer: D) -> Result<BTreeMap<K, V>, D::Error>
where
    D: serde::Deserializer<'de>,
    K: Deserialize<'de> + Ord,
    V: Deserialize<'de>,
{
    struct Entries<K, V>(std::marker::PhantomData<(K, V)>);
    impl<'de, K: Deserialize<'de> + Ord, V: Deserialize<'de>> serde::de::Visitor<'de> for Entries<K, V> {
        type Value = BTreeMap<K, V>;

        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("a map")
        }

        fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut entries = Vec::new();
            while let Some(entry) = map.next_entry()? {
                entries.push(entry);
            }
            Ok(entries.into_iter().collect())
        }
    }
    deserializer.deserialize_map(Entries(std::marker::PhantomData))
}

pub(super) fn load_state(path: &Path) -> Option<SetState> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// Whether a Java source directly declares a JPA mapping annotation.
///
/// A source set containing these annotations must be compiled as one unit: JPA metamodel
/// processors can change an embeddable's generated members when a different source changes.
/// Tokenising enough of Java here avoids treating imports, comments, strings, or arbitrary text
/// mentioning `Entity` as an annotation. Simple names count only when imported from JPA.
pub(super) fn is_jpa_mapping_source(path: &Path) -> bool {
    const NAMES: [&str; 6] = ["Entity", "Embeddable", "MappedSuperclass", "Id", "Embedded", "EmbeddedId"];
    let Ok(bytes) = std::fs::read(path) else { return false };
    let text = String::from_utf8_lossy(&bytes);
    let mut imported = BTreeSet::new();
    let mut wildcard_import = false;
    for line in text.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix("import ") else { continue };
        let rest = rest.strip_suffix(';').unwrap_or(rest);
        let Some(name) = rest.strip_prefix("javax.persistence.").or_else(|| rest.strip_prefix("jakarta.persistence."))
        else {
            continue;
        };
        if rest == "*" {
            wildcard_import = true;
        } else if NAMES.contains(&name) {
            imported.insert(name.to_owned());
        }
    }

    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'/' if bytes.get(i + 1) == Some(&b'/') => {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(bytes.len());
            }
            b'"' | b'\'' => {
                let quote = bytes[i];
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'\\' {
                        i = (i + 2).min(bytes.len());
                    } else if bytes[i] == quote {
                        i += 1;
                        break;
                    } else {
                        i += 1;
                    }
                }
            }
            b'@' => {
                i += 1;
                while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
                    i += 1;
                }
                let start = i;
                while i < bytes.len()
                    && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$' || bytes[i] == b'.')
                {
                    i += 1;
                }
                let name = &text[start..i];
                let simple = name.rsplit('.').next().unwrap_or(name);
                let qualified = name.starts_with("javax.persistence.") || name.starts_with("jakarta.persistence.");
                if NAMES.contains(&simple) && (qualified || wildcard_import || imported.contains(simple)) {
                    return true;
                }
            }
            _ => i += 1,
        }
    }
    false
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

/// The class names an import of `name` can mean: `a.B.C` is `a/B/C` or, nested, `a/B$C` or `a$B$C`.
pub(super) fn import_refs(name: &str) -> impl Iterator<Item = String> + '_ {
    let parts: Vec<&str> = if name.starts_with("java.") { Vec::new() } else { name.split('.').collect() };
    (1..=parts.len()).rev().map(move |packages| {
        let nested = &parts[packages..];
        let mut class = parts[..packages].join("/");
        for part in nested {
            class.push('$');
            class.push_str(part);
        }
        class
    })
}

/// The name a top-level class goes by in the sources that can see it. Nested classes are reached
/// through the class that declares them, whose API lists them.
fn source_name(class: &str) -> Option<String> {
    let name = class.rsplit('/').next().unwrap_or(class);
    (!name.contains('$') && name != "package-info" && name != "module-info").then(|| name.to_owned())
}

/// Whether a Java source may use one of `names`, constants or classes: javac leaves no trace of a
/// constant in the class, nor of the class a simple name would now mean, so the text tells.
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
    /// The names of the constants that changed, and of the constants and classes that came or went.
    pub names: BTreeSet<String>,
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
                out.names.extend(changed.map(|(n, _)| n.clone()));
            }
            None => {
                out.api.insert(name.clone());
                out.names.extend(record.source_names(name));
            }
        }
    }
    for (name, before) in old {
        if !new.contains_key(name) {
            out.api.insert(name.clone());
            out.names.extend(before.source_names(name));
        }
    }
    out
}
