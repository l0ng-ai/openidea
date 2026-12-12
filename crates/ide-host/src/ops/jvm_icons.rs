//! Bounded, read-only JVM presentation for visible files, also served remotely.
use crate::Host;
use ide_command::command;
use ide_core::{CancellationToken, IdeError, IdeResult, LanguageId};
use ide_syntax::{JvmPresentation, JvmTypeKind, JvmTypeNames, Snapshot, StructureService, jvm_type_header};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::Read,
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

pub const PREFIX_BYTES: u64 = 64 * 1024;
const MAX_BATCH: usize = 64;
const MAX_CACHE: usize = 4096;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JvmFilePresentation {
    pub path: PathBuf,
    pub presentation: JvmPresentation,
}

#[derive(Clone)]
struct Cached {
    modified: SystemTime,
    size: u64,
    presentation: JvmPresentation,
    names: JvmTypeNames,
}

/**
 * Classes whose superclass is an exception are exceptions too, so their icon matches.
 * Iterates to a fixed point so chains longer than two links resolve, and guards against
 * inheritance cycles. `kind` here is the already-known exception state of each class name.
 */
fn exception_classes(classes: &HashMap<String, (Option<String>, bool)>) -> HashSet<String> {
    let mut exceptions: HashSet<String> =
        classes.iter().filter(|(_, (_, is_exception))| *is_exception).map(|(name, _)| name.clone()).collect();
    loop {
        let mut grew = false;
        for (name, (super_name, _)) in classes {
            if super_name.as_ref().is_some_and(|s| exceptions.contains(s)) && exceptions.insert(name.clone()) {
                grew = true;
            }
        }
        if !grew {
            return exceptions;
        }
    }
}

fn prefix(path: &PathBuf) -> std::io::Result<String> {
    let mut bytes = Vec::new();
    File::open(path)?.take(PREFIX_BYTES).read_to_end(&mut bytes)?;
    // A truncated final UTF-8 character must not invalidate the entire prefix.
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// The presentation and declaration names of the file at `path` from its first [`PREFIX_BYTES`].
fn read_presentation(
    structure: &StructureService,
    path: &PathBuf,
    language: &LanguageId,
) -> IdeResult<(JvmPresentation, JvmTypeNames)> {
    let source = prefix(path)?;
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
    let read = |source: &str| {
        let snap = Snapshot::text(language, source);
        let cancel = CancellationToken::new();
        Ok::<_, ide_core::IdeError>((
            structure.jvm_presentation(&snap, stem, &cancel)?,
            structure.jvm_type_names(&snap, stem, &cancel)?,
        ))
    };
    let (presentation, names) = read(&source)?;
    // Cut off inside its body, a large file doesn't parse as a declaration: its header does.
    if presentation.kind.is_none()
        && source.len() as u64 >= PREFIX_BYTES
        && let Some(header) = jvm_type_header(&source)
    {
        return read(&format!("{header}}}"));
    }
    Ok((presentation, names))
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
        static CACHE: OnceLock<Mutex<HashMap<PathBuf, Cached>>> = OnceLock::new();
        let cache = CACHE.get_or_init(Default::default);
        let mut results: Vec<(PathBuf, JvmPresentation, JvmTypeNames)> = Vec::new();
        for path in paths {
            let language = match path.extension().and_then(|e| e.to_str()) {
                Some("java") => LanguageId::new("java"),
                Some("kt") => LanguageId::new("kotlin"),
                _ => continue,
            };
            let Ok(meta) = path.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            let Ok(modified) = meta.modified() else { continue };
            let hit =
                cache.lock().unwrap().get(&path).filter(|c| c.modified == modified && c.size == meta.len()).cloned();
            let (presentation, names) = if let Some(hit) = hit {
                (hit.presentation, hit.names)
            } else {
                let Ok((presentation, names)) = read_presentation(&project.structure, &path, &language) else {
                    continue;
                };
                let mut cache = cache.lock().unwrap();
                if cache.len() >= MAX_CACHE {
                    cache.clear();
                }
                cache.insert(
                    path.clone(),
                    Cached { modified, size: meta.len(), presentation: presentation.clone(), names: names.clone() },
                );
                (presentation, names)
            };
            results.push((path, presentation, names));
        }

        // A subclass of an exception is itself an exception. Build the class-name graph from
        // the accumulated cache so an exception and its subclass resolve even when only one
        // of them is in this batch, then fold the result into this batch's presentations.
        let classes: HashMap<String, (Option<String>, bool)> = cache
            .lock()
            .unwrap()
            .values()
            .filter_map(|c| {
                c.names.name.as_ref().map(|name| {
                    (name.clone(), (c.names.super_name.clone(), c.presentation.kind == Some(JvmTypeKind::Exception)))
                })
            })
            .collect();
        let exceptions = exception_classes(&classes);

        Ok(results
            .into_iter()
            .map(|(path, mut presentation, names)| {
                if names.name.as_ref().is_some_and(|n| exceptions.contains(n))
                    && matches!(presentation.kind, Some(JvmTypeKind::Class | JvmTypeKind::AbstractClass))
                {
                    presentation.kind = Some(JvmTypeKind::Exception);
                }
                JvmFilePresentation { path, presentation }
            })
            .collect())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn huge_files_read_only_a_prefix() {
        let path = std::env::temp_dir().join(format!("openidea-icon-prefix-{}.java", std::process::id()));
        let file = File::create(&path).unwrap();
        file.set_len(100 * 1024 * 1024).unwrap();
        assert_eq!(prefix(&path).unwrap().len(), PREFIX_BYTES as usize);
        std::fs::remove_file(path).unwrap();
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
    fn exception_classes_propagate_through_subclasses() {
        // Exc -> Exception, ExcE -> Exc, Deep -> ExcE; a cycle and unrelated classes stay out.
        let classes = HashMap::from([
            ("Exception".to_string(), (None, true)),
            ("Exc".to_string(), (Some("Exception".to_string()), false)),
            ("ExcE".to_string(), (Some("Exc".to_string()), false)),
            ("Deep".to_string(), (Some("ExcE".to_string()), false)),
            ("Plain".to_string(), (Some("Object".to_string()), false)),
            ("A".to_string(), (Some("B".to_string()), false)),
            ("B".to_string(), (Some("A".to_string()), false)),
        ]);
        let found = exception_classes(&classes);
        for name in ["Exception", "Exc", "ExcE", "Deep"] {
            assert!(found.contains(name), "{name} should be an exception");
        }
        for name in ["Plain", "A", "B"] {
            assert!(!found.contains(name), "{name} should not be an exception");
        }
    }
}

ide_command::domain!(jvm_icons: jvm_file_presentations);
