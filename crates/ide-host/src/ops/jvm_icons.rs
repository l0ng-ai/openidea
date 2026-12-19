//! Bounded, read-only JVM presentation for visible files, also served remotely.
use crate::Host;
use ide_command::command;
use ide_core::{CancellationToken, IdeError, IdeResult, LanguageId};
use ide_index::ProjectIndex;
use ide_syntax::{JvmPresentation, JvmTypeKind, JvmTypeNames, Snapshot, StructureService, jvm_type_header};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::{
    collections::HashMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

pub const PREFIX_BYTES: u64 = 64 * 1024;
const MAX_BATCH: usize = 64;
const MAX_CACHE: usize = 4096;
const MAX_BASES: usize = 12;
const MAX_CANDIDATES: usize = 8;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JvmFilePresentation {
    pub path: PathBuf,
    pub presentation: JvmPresentation,
    /// Simple names to invalidate on a change, including a missing immediate base.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bases: Vec<String>,
}

#[derive(Clone)]
struct Cached {
    modified: SystemTime,
    size: u64,
    presentation: JvmPresentation,
    names: JvmTypeNames,
}

fn prefix(path: &Path) -> std::io::Result<String> {
    let bytes = match ide_vfs::split_archive_path(path) {
        Some((archive, entry)) => {
            let mut bytes = ide_vfs::read_archive_entry(&archive, &entry).map_err(std::io::Error::other)?.0;
            bytes.truncate(PREFIX_BYTES as usize);
            bytes
        }
        None => {
            let mut bytes = Vec::new();
            File::open(path)?.take(PREFIX_BYTES).read_to_end(&mut bytes)?;
            bytes
        }
    };
    // A truncated final UTF-8 character must not invalidate the entire prefix.
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// The presentation of the file at `path` from its first [`PREFIX_BYTES`].
fn read_presentation(
    structure: &StructureService,
    path: &Path,
    language: &LanguageId,
) -> IdeResult<(JvmPresentation, JvmTypeNames)> {
    let source = prefix(path)?;
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
    let present =
        |source: &str| structure.jvm_declaration(&Snapshot::text(language, source), stem, &CancellationToken::new());
    let presentation = present(&source)?;
    // Cut off inside its body, a large file doesn't parse as a declaration: its header does.
    if presentation.0.kind.is_none()
        && source.len() as u64 >= PREFIX_BYTES
        && let Some(header) = jvm_type_header(&source)
    {
        return Ok(present(&format!("{header}}}"))?);
    }
    Ok(presentation)
}

/// The presentation of a compiled class, from its header.
fn read_class(path: &Path) -> Option<JvmPresentation> {
    let bytes = match ide_vfs::split_archive_path(path) {
        Some((archive, entry)) => ide_vfs::read_archive_entry(&archive, &entry).ok()?.0,
        None => std::fs::read(path).ok()?,
    };
    let (access, base) = ide_build::jbuild::class_file_header(&bytes)?;
    let kind = match (access, base.as_deref()) {
        (a, _) if a & 0x2000 != 0 => JvmTypeKind::Annotation,
        (a, _) if a & 0x0200 != 0 => JvmTypeKind::Interface,
        (a, _) if a & 0x4000 != 0 => JvmTypeKind::Enum,
        (_, Some("java/lang/Record")) => JvmTypeKind::Record,
        // Only the platform's own bases tell: any other class may be named `…Exception`.
        (_, Some(base))
            if base.starts_with("java/") && ["Throwable", "Exception", "Error"].iter().any(|s| base.ends_with(s)) =>
        {
            JvmTypeKind::Exception
        }
        (a, _) if a & 0x0400 != 0 => JvmTypeKind::AbstractClass,
        _ => JvmTypeKind::Class,
    };
    Some(JvmPresentation { kind: Some(kind), ..Default::default() })
}

// Cache only syntax for one file. Resolved ancestry belongs to this project's current index.
fn declaration(structure: &StructureService, path: &Path) -> Option<Cached> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Cached>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let language = match path.extension()?.to_str()? {
        "java" => Some(LanguageId::new("java")),
        "kt" => Some(LanguageId::new("kotlin")),
        "class" => None,
        _ => return None,
    };
    // An archive's entries change with it.
    let file = ide_vfs::split_archive_path(path).map_or_else(|| path.to_owned(), |(archive, _)| archive);
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified = meta.modified().ok()?;
    let size = meta.len();
    if let Some(hit) = cache.lock().unwrap().get(path).filter(|c| c.modified == modified && c.size == size) {
        return Some(hit.clone());
    }
    let (presentation, names) = match &language {
        Some(language) => read_presentation(structure, path, language).ok()?,
        None => (read_class(path)?, JvmTypeNames::default()),
    };
    let entry = Cached { modified, size, presentation, names };
    let mut cache = cache.lock().unwrap();
    if cache.len() >= MAX_CACHE {
        cache.clear();
    }
    cache.insert(path.to_owned(), entry.clone());
    Some(entry)
}

struct Batch<'a> {
    index: &'a ProjectIndex,
    structure: &'a StructureService,
    files: HashMap<PathBuf, Option<Cached>>,
}

impl Batch<'_> {
    fn load(&mut self, path: PathBuf) -> Option<Cached> {
        self.files.entry(path).or_insert_with_key(|p| declaration(self.structure, p)).clone()
    }

    fn throwable(&mut self, mut names: JvmTypeNames, bases: &mut Vec<String>) -> bool {
        let mut seen = Vec::new();
        let mut budget = MAX_BASES;
        while let Some(base) = names.qualified_base() {
            if seen.len() == MAX_BASES || seen.contains(&base) {
                return false;
            }
            let stem = base.rsplit('.').next().unwrap();
            bases.push(stem.to_owned());
            let mut exact = Vec::new();
            let mut wildcard = Vec::new();
            for ext in ["java", "kt"] {
                let Some(paths) = self.index.source_candidates(&format!("{stem}.{ext}"), MAX_CANDIDATES.min(budget))
                else {
                    return false;
                };
                budget -= paths.len();
                for path in paths {
                    let Some(file) = self.load(path) else { continue };
                    let Some(name) = file.names.name.as_deref() else { continue };
                    if name == base {
                        exact.push(file);
                    } else if names.imported_base(name) {
                        wildcard.push(file);
                    }
                }
            }
            // A current-package or explicitly imported type takes precedence over wildcard imports.
            let mut matches = if exact.is_empty() { wildcard } else { exact };
            let Some(parent) = matches.pop() else { return names.extends_exception() };
            if !matches.is_empty()
                || !matches!(parent.presentation.kind, Some(JvmTypeKind::Class | JvmTypeKind::AbstractClass))
            {
                return false;
            }
            seen.push(base);
            names = parent.names;
        }
        false
    }

    fn resolve(&mut self, path: PathBuf) -> Option<JvmFilePresentation> {
        let Cached { mut presentation, names, .. } = self.load(path.clone())?;
        let mut bases = Vec::new();
        if path.extension().is_some_and(|ext| ext == "java")
            && matches!(presentation.kind, Some(JvmTypeKind::Class | JvmTypeKind::AbstractClass))
            && self.throwable(names, &mut bases)
        {
            presentation.kind = Some(JvmTypeKind::Exception);
        }
        Some(JvmFilePresentation { path, presentation, bases })
    }
}

/// The declared type of a `.class` file, read from its `access_flags` (JVMS §4.1).
/// Unlike [`jvm_file_presentations`] this needs no source, index or language
/// server, so library class files get their real icon before any document opens.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ClassKind {
    Class,
    Interface,
    Enum,
    Annotation,
    AbstractClass,
}

const ACC_INTERFACE: u16 = 0x0200;
const ACC_ABSTRACT: u16 = 0x0400;
const ACC_ANNOTATION: u16 = 0x2000;
const ACC_ENUM: u16 = 0x4000;

fn class_kind_of(access: u16) -> ClassKind {
    if access & ACC_ANNOTATION != 0 {
        ClassKind::Annotation
    } else if access & ACC_ENUM != 0 {
        ClassKind::Enum
    } else if access & ACC_INTERFACE != 0 {
        ClassKind::Interface
    } else if access & ACC_ABSTRACT != 0 {
        ClassKind::AbstractClass
    } else {
        ClassKind::Class
    }
}

/// Reads the declared type of each `.class` path (a plain file or an archive entry).
#[command(trust = always)]
pub async fn jvm_class_kinds(host: &Host, window: &str, paths: Vec<PathBuf>) -> IdeResult<Vec<Option<ClassKind>>> {
    if paths.len() > MAX_BATCH {
        return Err(IdeError::invalid("at most 64 class files per batch"));
    }
    let _ = host.project(window)?;
    host.blocking(move || {
        Ok(paths
            .into_iter()
            .map(|path| {
                let bytes = match ide_vfs::split_archive_path(&path) {
                    Some((archive, entry)) => ide_vfs::read_archive_entry(&archive, &entry).ok().map(|(b, _)| b),
                    None => std::fs::read(&path).ok(),
                }?;
                ide_build::jbuild::class_file_access(&bytes).map(class_kind_of)
            })
            .collect())
    })
    .await
}

#[command(trust = always)]
pub async fn jvm_file_presentations(
    host: &Host,
    window: &str,
    paths: Vec<PathBuf>,
) -> IdeResult<Vec<JvmFilePresentation>> {
    if paths.len() > MAX_BATCH {
        return Err(IdeError::invalid("at most 64 JVM files per batch"));
    }
    let project = host.project(window)?;
    host.blocking(move || {
        let mut batch = Batch { index: &project.index, structure: &project.structure, files: HashMap::new() };
        Ok(paths.into_iter().filter_map(|path| batch.resolve(path)).collect())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Arc, time::Duration};

    #[test]
    fn class_kind_reads_access_flags() {
        assert_eq!(class_kind_of(0x0021), super::ClassKind::Class);
        assert_eq!(class_kind_of(0x0401), super::ClassKind::AbstractClass);
        assert_eq!(class_kind_of(0x0601), super::ClassKind::Interface);
        assert_eq!(class_kind_of(0x4001), super::ClassKind::Enum);
        assert_eq!(class_kind_of(0x6001), super::ClassKind::Annotation);
    }

    #[test]
    fn hierarchy_uses_only_unambiguous_indexed_classes_and_stops_at_cycles() {
        use JvmTypeKind::*;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("sources");
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        for (path, text) in [
            ("a/Leaf.java", "package a; abstract class Leaf extends @Mark Mid {}"),
            ("a/Mid.java", "package a; import b.*; class Mid extends Parent {}"),
            ("b/Parent.kt", "package b\nabstract class Parent : java.lang.Throwable()"),
            ("c/Parent.java", "package c; class Parent {}"),
            ("c/Other.java", "package c; class Other extends Parent {}"),
            ("a/Problem.java", "package a; public class Problem extends Exception {}"),
            ("b/Problem.java", "package b; public class Problem {}"),
            ("a/Local.java", "package a; import b.*; class Local extends Problem {}"),
            ("b/Plain.java", "package b; import a.*; class Plain extends Problem {}"),
            ("d/Clash.java", "package d; import a.*; import b.*; class Clash extends Problem {}"),
            // Java candidates are visited before Kotlin, so both wildcard hits precede this exact match.
            ("c/Problem.kt", "package c\nopen class Problem : Exception()"),
            ("c/Local.java", "package c; import a.*; import b.*; class Local extends Problem {}"),
            ("Cycle.java", "class Cycle extends Loop {}"),
            ("Loop.java", "class Loop extends Cycle {}"),
            ("Fake.java", "class Fake extends vendor.UnknownError {}"),
            ("Shadow.java", "class Shadow extends Exception {}"),
            ("Exception.java", "class Exception {}"),
            ("Real.java", "class Real extends java.lang.Exception {}"),
            ("first/Base.java", "package shared; class Base extends Error {}"),
            ("second/Base.java", "package shared; class Base {}"),
            ("Ambiguous.java", "class Ambiguous extends shared.Base {}"),
        ] {
            let path = root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let syntax = Arc::new(ide_language::Syntax::new());
        let index = ProjectIndex::open(
            &root,
            &dir.path().join("cache"),
            Vec::new(),
            vec![],
            Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
            syntax.clone(),
            Arc::new(ide_core::NullSink),
        )
        .unwrap();
        assert!(index.wait_idle(Duration::from_secs(30)));
        let structure = StructureService::new(Arc::new(ide_language::SyntaxCache::new(syntax)));
        let mut batch = Batch { index: &index, structure: &structure, files: HashMap::new() };
        let leaf = batch.resolve(root.join("a/Leaf.java")).unwrap();
        assert_eq!(leaf.presentation.kind, Some(Exception));
        assert_eq!(leaf.bases, ["Mid", "Parent", "Throwable"]);
        for (path, expected) in [
            ("c/Other.java", Class),
            ("a/Local.java", Exception),
            ("b/Plain.java", Class),
            ("d/Clash.java", Class),
            ("c/Local.java", Exception),
            ("b/Parent.kt", AbstractClass),
            ("a/Mid.java", Exception),
            ("Cycle.java", Class),
            ("Fake.java", Class),
            ("Shadow.java", Class),
            ("Real.java", Exception),
            ("Ambiguous.java", Class),
        ] {
            assert_eq!(batch.resolve(root.join(path)).unwrap().presentation.kind, Some(expected), "{path}");
        }
    }

    #[test]
    fn huge_files_read_only_a_prefix() {
        let path = std::env::temp_dir().join(format!("openidea-icon-prefix-{}.java", std::process::id()));
        let file = File::create(&path).unwrap();
        file.set_len(100 * 1024 * 1024).unwrap();
        assert_eq!(prefix(&path).unwrap().len(), PREFIX_BYTES as usize);
        std::fs::remove_file(path).unwrap();
    }

    /// A class file with nothing but its header.
    fn class_bytes(access: u16, base: &str) -> Vec<u8> {
        let mut out = vec![0xCA, 0xFE, 0xBA, 0xBE, 0, 0, 0, 61, 0, 5];
        for (i, name) in ["p/Lib", base].iter().enumerate() {
            out.push(1);
            out.extend(u16::try_from(name.len()).unwrap().to_be_bytes());
            out.extend(name.as_bytes());
            out.extend([7, 0, 2 * i as u8 + 1]);
        }
        out.extend(access.to_be_bytes());
        out.extend([0, 2, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0]);
        out
    }

    #[test]
    fn library_archives_show_the_kinds_of_their_sources_and_classes() {
        use JvmTypeKind::*;
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let jar = dir.path().join("lib.jar");
        let mut zip = zip::ZipWriter::new(File::create(&jar).unwrap());
        for (name, bytes) in [
            ("p/Api.java", b"package p; public interface Api {}".to_vec()),
            ("p/Plain.class", class_bytes(0x0021, "java/lang/Object")),
            ("p/Base.class", class_bytes(0x0421, "java/lang/Object")),
            ("p/Face.class", class_bytes(0x0601, "java/lang/Object")),
            ("p/Note.class", class_bytes(0x2601, "java/lang/Object")),
            ("p/Color.class", class_bytes(0x4031, "java/lang/Enum")),
            ("p/Point.class", class_bytes(0x0031, "java/lang/Record")),
            ("p/Broken.class", class_bytes(0x0021, "java/io/IOException")),
        ] {
            zip.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(&bytes).unwrap();
        }
        zip.finish().unwrap();
        let syntax = std::sync::Arc::new(ide_language::Syntax::new());
        let structure = StructureService::new(std::sync::Arc::new(ide_language::SyntaxCache::new(syntax)));
        let kind = |entry: &str| {
            declaration(&structure, &ide_vfs::archive_entry_path(&jar, entry)).and_then(|d| d.presentation.kind)
        };
        for (entry, expected) in [
            ("p/Api.java", Interface),
            ("p/Plain.class", Class),
            ("p/Base.class", AbstractClass),
            ("p/Face.class", Interface),
            ("p/Note.class", Annotation),
            ("p/Color.class", Enum),
            ("p/Point.class", Record),
            ("p/Broken.class", Exception),
        ] {
            assert_eq!(kind(entry), Some(expected), "{entry}");
        }
        assert_eq!(kind("p/Missing.class"), None);
    }

    #[test]
    fn large_files_cut_off_in_their_body_keep_their_kind() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Foo.java");
        let mut text = String::from("package a;\n\n@Service\npublic class Foo implements IFoo {\n");
        while text.len() < PREFIX_BYTES as usize + 1024 {
            // The prefix ends inside one of these comments.
            text.push_str("    /**\n     * Does something.\n     */\n    public void m() { call(\"x\"); }\n");
        }
        std::fs::write(&path, &text).unwrap();
        let syntax = std::sync::Arc::new(ide_language::Syntax::new());
        let structure = StructureService::new(std::sync::Arc::new(ide_language::SyntaxCache::new(syntax)));
        let java = LanguageId::new("java");
        let (presentation, _) = read_presentation(&structure, &path, &java).unwrap();
        assert_eq!(presentation.kind, Some(ide_syntax::JvmTypeKind::Class));
    }

    #[test]
    fn jdk_sources_in_src_zip_resolve_to_their_declared_kind() {
        use ide_syntax::JvmTypeKind::{AbstractClass, Class, Interface};
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let zip = dir.path().join("src.zip");
        let mut writer = zip::ZipWriter::new(File::create(&zip).unwrap());
        for (name, text) in [
            ("java.base/java/lang/String.java", "package java.lang; public final class String {}"),
            ("java.base/java/lang/CharSequence.java", "package java.lang; public interface CharSequence {}"),
            ("java.base/java/lang/Enum.java", "package java.lang; public abstract class Enum<T> {}"),
        ] {
            writer.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            writer.write_all(text.as_bytes()).unwrap();
        }
        writer.finish().unwrap();

        // The prefix is read from the archive entry, not from a file on disk.
        let path = ide_vfs::archive_entry_path(&zip, "java.base/java/lang/CharSequence.java");
        assert!(prefix(&path).unwrap().contains("interface CharSequence"));

        let syntax = Arc::new(ide_language::Syntax::new());
        let structure = StructureService::new(Arc::new(ide_language::SyntaxCache::new(syntax)));
        for (entry, expected) in [
            ("java.base/java/lang/String.java", Class),
            ("java.base/java/lang/CharSequence.java", Interface),
            ("java.base/java/lang/Enum.java", AbstractClass),
        ] {
            let path = ide_vfs::archive_entry_path(&zip, entry);
            let cached = declaration(&structure, &path).unwrap_or_else(|| panic!("no presentation for {entry}"));
            assert_eq!(cached.presentation.kind, Some(expected), "{entry}");
        }
    }
}

ide_command::domain!(jvm_icons: jvm_file_presentations, jvm_class_kinds);
