//! Usages in dependencies for java-analyzer. It searches a library symbol in the project's
//! sources and in the library files that are open, so for Project and Libraries the classes
//! of the jars that mention the symbol are found through their constant pools, materialized
//! (`java-analyzer/classFile`) and opened for a second search.

use crate::convert::goto_response;
use crate::scope::{TransientFiles, Widened};
use crate::text::DocText;
use crate::types::ReferencesIncomplete;
use crate::{DocSnap, LspManager, Target, java_project, uri};
use futures::StreamExt;
use ide_core::{CancellationToken, IdeError, IdeResult, LanguageId, Location, Pos};
use lsp_types as lsp;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Library classes opened for one search at most.
const MAX_CLASSES: usize = 300;
/// Larger class files are not read.
const MAX_CLASS_BYTES: u64 = 8 << 20;

/// The library symbol a search is about.
struct Symbol {
    /// Internal name of the top-level class declaring it (`net/minecraft/Outer`).
    owner: String,
    /// Its name when it is not that class itself: a member or a nested class.
    member: Option<String>,
}

/// The library files opened for a search: closed on drop.
struct LibraryMentions<'a> {
    files: TransientFiles<'a>,
    /// Some classes were left out: more than [`MAX_CLASSES`].
    truncated: bool,
    /// Some classes could not be opened.
    failed: bool,
}

/// Whether `t` can list, materialize and locate library classes.
pub(crate) fn supported(t: &Target) -> bool {
    let caps = t.caps();
    caps.open_close
        && [java_project::CLASSPATH, java_project::CLASS_FILE, java_project::SOURCE_ORIGIN]
            .iter()
            .all(|method| caps.raw["experimental"][*method] == true)
}

impl LspManager {
    /// Adds to `found` what `query` answers with the library classes that mention the symbol
    /// at `pos` open. A failure keeps `found`, marked incomplete.
    pub(crate) async fn with_library_usages<F, Fut>(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        cancel: &CancellationToken,
        mut found: Widened<Vec<Location>>,
        query: F,
    ) -> IdeResult<Widened<Vec<Location>>>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = IdeResult<Vec<Location>>>,
    {
        let search = async {
            let Some(mentions) = self.open_library_mentions(snap, t, pos, cancel).await? else { return Ok(None) };
            let more = match mentions.files.files.is_empty() {
                true => Vec::new(),
                false => query().await?,
            };
            let incomplete = match (mentions.truncated, mentions.failed || mentions.files.skipped) {
                (true, _) => Some(ReferencesIncomplete::TooManyFiles),
                (false, true) => Some(ReferencesIncomplete::FilesSkipped),
                (false, false) => None,
            };
            Ok::<_, IdeError>(Some((more, incomplete)))
        };
        match search.await {
            Ok(Some((more, incomplete))) => {
                found.second.get_or_insert_default().extend(more);
                found.incomplete = found.incomplete.or(incomplete);
            }
            Ok(None) => {}
            Err(_) if cancel.is_cancelled() => return Err(IdeError::cancelled()),
            Err(e) => {
                tracing::warn!("{}: usages in libraries: {}", t.server.name, e.message);
                found.incomplete = found.incomplete.or(Some(ReferencesIncomplete::FilesSkipped));
            }
        }
        Ok(found)
    }

    /// Opens on `t` the library classes that mention the symbol at `pos`; `None` when it is
    /// not declared in a library.
    async fn open_library_mentions<'a>(
        &'a self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<LibraryMentions<'a>>> {
        let Some((symbol, origin_jar)) = self.library_symbol(snap, t, pos, cancel).await? else {
            return Ok(None);
        };
        // The declaring jar first: its classes are kept when there are too many.
        let jars: Vec<PathBuf> = origin_jar.into_iter().chain(self.library_jars(snap, t, cancel).await).collect();
        let scan_cancel = cancel.clone();
        let found = tokio::task::spawn_blocking(move || mentioning_classes(&jars, &symbol, &scan_cancel))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let truncated = found.len() > MAX_CLASSES;
        let mut failed = false;
        let answers: Vec<IdeResult<Option<Value>>> = futures::stream::iter(found.into_iter().take(MAX_CLASSES))
            .map(|(jar, class)| async move {
                let params = json!({ "archive": uri::path_to_uri_string(&jar), "binaryName": class });
                self.call(t, java_project::CLASS_FILE, params, Some(cancel), crate::LONG_TIMEOUT).await
            })
            .buffered(8)
            .collect()
            .await;
        let mut files = Vec::new();
        for answer in answers {
            match answer {
                Ok(found) => files.extend(found.and_then(|v| uri::uri_to_path(v["uri"].as_str()?))),
                Err(e) => {
                    tracing::debug!("{}: {}: {}", t.server.name, java_project::CLASS_FILE, e.message);
                    failed = true;
                }
            }
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let files = self.open_transient(t, files, cancel).await;
        Ok(Some(LibraryMentions { files, truncated, failed }))
    }

    /// The symbol at `pos` and the jar that declares it, when that is a library file.
    async fn library_symbol(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<(Symbol, Option<PathBuf>)>> {
        let definition: Option<lsp::GotoDefinitionResponse> = self
            .call(t, "textDocument/definition", snap.pos_params(t, pos), Some(cancel), crate::DEFAULT_TIMEOUT)
            .await?;
        let definition = definition.and_then(|r| goto_response(&self.conv(t.enc()), r).into_iter().next());
        // A declaration in a library file may have no definition of its own.
        let (path, at) = match definition {
            Some(location) => (location.path.to_path_buf(), location.range.start),
            None => (snap.path.clone(), pos),
        };
        let origin: Option<Value> = self
            .call(
                t,
                java_project::SOURCE_ORIGIN,
                json!({ "uri": uri::path_to_uri_string(&path) }),
                Some(cancel),
                crate::DEFAULT_TIMEOUT,
            )
            .await?;
        let Some(origin) = origin else { return Ok(None) };
        let Some(owner) = origin["entry"].as_str().and_then(owner_class) else { return Ok(None) };
        let text = match path == snap.path {
            true => snap.text.clone(),
            false => match tokio::fs::read_to_string(&path).await {
                Ok(text) => std::sync::Arc::new(DocText::new(&text)),
                Err(_) => return Ok(None),
            },
        };
        let Some(word) = text.word_range_at(at).and_then(|r| {
            text.as_str().get(text.byte_offset(r.start)..text.byte_offset(r.end)).filter(|w| !w.is_empty())
        }) else {
            return Ok(None);
        };
        let simple = owner.rsplit('/').next().unwrap_or(&owner);
        let member = (word != simple).then(|| word.to_owned());
        let jar = ["binaryArchive", "archive"].iter().find_map(|key| origin[*key].as_str()).and_then(uri::uri_to_path);
        Ok(Some((Symbol { owner, member }, jar)))
    }

    /// The jars on the test classpath of the file's module. A library file belongs to no
    /// module: an open project file's is taken then.
    async fn library_jars(&self, snap: &DocSnap, t: &Target, cancel: &CancellationToken) -> Vec<PathBuf> {
        let java = LanguageId::new("java");
        let open: Vec<PathBuf> = self
            .docs
            .lock()
            .values()
            .filter(|d| d.language == java && d.path.starts_with(&self.project_root))
            .map(|d| d.path.clone())
            .collect();
        for path in std::iter::once(snap.path.clone()).chain(open) {
            let params = java_project::classpath_params(&path, true);
            let reply: IdeResult<Value> =
                self.call(t, java_project::CLASSPATH, params, Some(cancel), crate::LONG_TIMEOUT).await;
            match reply.ok().as_ref().and_then(java_project::parse) {
                Some(found) => return found.classpath.class_paths.into_iter().map(PathBuf::from).collect(),
                None if cancel.is_cancelled() => break,
                None => {}
            }
        }
        Vec::new()
    }
}

/// `net/x/Outer.java`, `net/x/Outer.class` or a JDK's `java.base/java/util/List.java` →
/// the internal name of the class.
fn owner_class(entry: &str) -> Option<String> {
    let name = entry.strip_suffix(".java").or_else(|| entry.strip_suffix(".class"))?;
    Some(match name.split_once('/') {
        Some((module, rest)) if module.contains('.') => rest.to_owned(),
        _ => name.to_owned(),
    })
}

/// What a class file says about other classes.
struct ClassRefs<'a> {
    name: &'a str,
    /// Superclass and interfaces.
    supers: Vec<&'a str>,
    /// `CONSTANT_Class` names.
    classes: Vec<&'a str>,
    utf8: Vec<&'a str>,
}

fn class_refs(bytes: &[u8]) -> Option<ClassRefs<'_>> {
    fn take<'a>(rest: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
        let (head, tail) = rest.split_at_checked(n)?;
        *rest = tail;
        Some(head)
    }
    fn u16_at(rest: &mut &[u8]) -> Option<usize> {
        take(rest, 2).map(|b| usize::from(u16::from_be_bytes([b[0], b[1]])))
    }
    let mut rest = bytes;
    if take(&mut rest, 4)? != [0xca, 0xfe, 0xba, 0xbe] {
        return None;
    }
    take(&mut rest, 4)?;
    let count = u16_at(&mut rest)?;
    let mut strings: HashMap<usize, &str> = HashMap::new();
    let mut classes: HashMap<usize, usize> = HashMap::new();
    let mut i = 1;
    while i < count {
        let tag = take(&mut rest, 1)?[0];
        match tag {
            1 => {
                let len = u16_at(&mut rest)?;
                // Names with characters outside modified UTF-8's common part are not searched.
                if let Ok(s) = std::str::from_utf8(take(&mut rest, len)?) {
                    strings.insert(i, s);
                }
            }
            7 => {
                classes.insert(i, u16_at(&mut rest)?);
            }
            8 | 16 | 19 | 20 => _ = take(&mut rest, 2)?,
            15 => _ = take(&mut rest, 3)?,
            3 | 4 | 9 | 10 | 11 | 12 | 17 | 18 => _ = take(&mut rest, 4)?,
            // long and double take two entries.
            5 | 6 => {
                take(&mut rest, 8)?;
                i += 1;
            }
            _ => return None,
        }
        i += 1;
    }
    let name_of = |index: usize| classes.get(&index).and_then(|utf8| strings.get(utf8)).copied();
    take(&mut rest, 2)?;
    let name = name_of(u16_at(&mut rest)?)?;
    let superclass = name_of(u16_at(&mut rest)?);
    let interfaces = u16_at(&mut rest)?;
    let mut supers: Vec<&str> = superclass.into_iter().collect();
    for _ in 0..interfaces {
        supers.extend(name_of(u16_at(&mut rest)?));
    }
    Some(ClassRefs {
        name,
        supers,
        classes: classes.keys().filter_map(|&index| name_of(index)).collect(),
        utf8: strings.into_values().collect(),
    })
}

/// Whether a constant (a name, descriptor or signature) names `class` or a class nested in it.
fn mentions(constant: &str, class: &str) -> bool {
    constant.match_indices(class).any(|(at, _)| {
        let before = &constant[..at];
        let after = constant[at + class.len()..].chars().next();
        // Not part of a longer package or class name.
        (before.is_empty() || before.ends_with(['L', '['])) && matches!(after, None | Some(';' | '<' | '$' | '.'))
    })
}

fn outermost(class: &str) -> &str {
    let simple = class.rfind('/').map_or(0, |i| i + 1);
    match class[simple..].find('$') {
        Some(i) if i > 0 => &class[..simple + i],
        _ => class,
    }
}

/// The top-level classes of `jars` that may use `symbol`, in the order of the jars.
/// A member is also used through subclasses of its class, which need not name it.
/// Inlined constants leave nothing in the classes that use them and are not found.
fn mentioning_classes(jars: &[PathBuf], symbol: &Symbol, cancel: &CancellationToken) -> Vec<(PathBuf, String)> {
    let mut read = HashSet::new();
    let mut subclasses: HashMap<String, Vec<String>> = HashMap::new();
    // (jar, class, names the owner, the classes it refers to)
    let mut possible: Vec<(PathBuf, String, bool, Vec<String>)> = Vec::new();
    for jar in jars {
        // Compared canonically, but sent as given: Windows canonicalizes a path longer than 260
        // characters (Loom's jars) to a `\\?\` one, which has no URI the server accepts.
        if !read.insert(dunce::canonicalize(jar).unwrap_or_else(|_| jar.clone())) {
            continue;
        }
        for_each_class(jar, cancel, |bytes| {
            let Some(refs) = class_refs(bytes) else { return };
            if symbol.member.is_some() {
                for parent in &refs.supers {
                    subclasses.entry((*parent).to_owned()).or_default().push(refs.name.to_owned());
                }
            }
            if symbol.member.as_deref().is_some_and(|member| !refs.utf8.contains(&member)) {
                return;
            }
            let named = refs.utf8.iter().any(|s| mentions(s, &symbol.owner));
            if !named && symbol.member.is_none() {
                return;
            }
            let referred = match named {
                true => Vec::new(),
                false => refs.classes.iter().map(|c| (*c).to_owned()).collect(),
            };
            possible.push((jar.clone(), refs.name.to_owned(), named, referred));
        });
    }
    let mut related: HashSet<&str> = HashSet::new();
    let mut pending: Vec<&str> = vec![&symbol.owner];
    while let Some(class) = pending.pop() {
        if related.insert(class) {
            pending.extend(subclasses.get(class).into_iter().flatten().map(String::as_str));
        }
    }
    let mut seen = HashSet::new();
    possible
        .into_iter()
        .filter(|(_, name, named, referred)| {
            *named || related.contains(name.as_str()) || referred.iter().any(|c| related.contains(c.as_str()))
        })
        .filter_map(|(jar, name, _, _)| {
            let class = (jar, outermost(&name).to_owned());
            seen.insert(class.clone()).then_some(class)
        })
        .collect()
}

/// The classes of a jar; anything else (a directory, the JDK's `lib/modules`) has none.
fn for_each_class(jar: &Path, cancel: &CancellationToken, mut f: impl FnMut(&[u8])) {
    let Ok(file) = std::fs::File::open(jar) else { return };
    let Ok(mut archive) = zip::ZipArchive::new(std::io::BufReader::new(file)) else { return };
    let mut bytes = Vec::new();
    for i in 0..archive.len() {
        if cancel.is_cancelled() {
            return;
        }
        let Ok(mut entry) = archive.by_index(i) else { continue };
        let is_class = entry.name().is_ok_and(|name| {
            name.ends_with(".class") && !name.ends_with("-info.class") && !name.starts_with("META-INF/")
        });
        if !is_class || entry.size() > MAX_CLASS_BYTES {
            continue;
        }
        bytes.clear();
        if entry.read_to_end(&mut bytes).is_ok() {
            f(&bytes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_is_the_class_of_the_source_entry() {
        assert_eq!(owner_class("net/x/Screen.java").as_deref(), Some("net/x/Screen"));
        assert_eq!(owner_class("net/x/Screen.class").as_deref(), Some("net/x/Screen"));
        assert_eq!(owner_class("java.base/java/util/List.java").as_deref(), Some("java/util/List"));
    }

    #[test]
    fn a_class_is_named_by_whole_names_only() {
        for constant in ["a/Screen", "La/Screen;", "()La/Screen<TT;>;", "[La/Screen;", "a/Screen$Inner"] {
            assert!(mentions(constant, "a/Screen"), "{constant}");
        }
        for constant in ["a/ScreenHandler", "La/Screens;", "ba/Screen", "Lb/a/Screen;"] {
            assert!(!mentions(constant, "a/Screen"), "{constant}");
        }
    }

    /// A class file with only what the search reads.
    fn class(name: &str, parent: &str, utf8: &[&str]) -> Vec<u8> {
        let mut pool = Vec::new();
        for (i, s) in [name, parent].iter().enumerate() {
            pool.push(1);
            pool.extend((s.len() as u16).to_be_bytes());
            pool.extend(s.as_bytes());
            pool.push(7);
            pool.extend((i as u16 * 2 + 1).to_be_bytes());
        }
        let mut count = 5;
        for s in utf8 {
            let (s, is_class) = s.strip_prefix("class:").map_or((*s, false), |s| (s, true));
            pool.push(1);
            pool.extend((s.len() as u16).to_be_bytes());
            pool.extend(s.as_bytes());
            if is_class {
                pool.push(7);
                pool.extend((count as u16).to_be_bytes());
                count += 1;
            }
            count += 1;
        }
        let mut bytes = vec![0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 65];
        bytes.extend((count as u16).to_be_bytes());
        bytes.extend(pool);
        // access, this_class, super_class, interfaces
        bytes.extend([0, 0, 0, 2, 0, 4, 0, 0]);
        bytes
    }

    fn jar(path: &Path, classes: &[(&str, &str, &[&str])]) {
        use std::io::Write;
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (name, parent, utf8) in classes {
            zip.start_file(format!("{name}.class"), zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(&class(name, parent, utf8)).unwrap();
        }
        zip.finish().unwrap();
    }

    fn names(jar: &Path, owner: &str, member: Option<&str>) -> Vec<String> {
        let symbol = Symbol { owner: owner.into(), member: member.map(Into::into) };
        let mut names: Vec<String> = mentioning_classes(&[jar.to_path_buf()], &symbol, &Default::default())
            .into_iter()
            .map(|(_, name)| name)
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_long_jar_path_is_kept_as_given() {
        let dir = tempfile::tempdir().unwrap();
        let deep = dir.path().join("d".repeat(120)).join("e".repeat(120));
        std::fs::create_dir_all(&deep).unwrap();
        let path = deep.join("game.jar");
        jar(&path, &[("a/Screen", "java/lang/Object", &[])]);
        let symbol = Symbol { owner: "a/Screen".into(), member: None };
        let found = mentioning_classes(&[path.clone(), path.clone()], &symbol, &Default::default());
        assert_eq!(found, [(path, "a/Screen".to_owned())]);
    }

    #[test]
    fn finds_the_classes_that_may_use_a_symbol() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("game.jar");
        let object = "java/lang/Object";
        jar(
            &path,
            &[
                ("a/Screen", object, &["draw"]),
                ("a/Menus$1", object, &["La/Screen;"]),
                ("a/Furnace", "a/Screen", &[]),
                // Calls the member through the subclass, never naming `a/Screen`.
                ("a/Kitchen", object, &["class:a/Furnace", "draw"]),
                ("a/Painter", object, &["draw"]),
            ],
        );
        assert_eq!(names(&path, "a/Screen", None), ["a/Furnace", "a/Menus", "a/Screen"]);
        assert_eq!(names(&path, "a/Screen", Some("draw")), ["a/Kitchen", "a/Screen"]);
    }
}
