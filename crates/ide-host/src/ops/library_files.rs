//! The files of the library archives and folders listed under External Libraries, for the Files tab
//! with non-project items. Each project keeps the list of its current roots, with every root's file
//! names as read at the root's stamp: a change of roots reads again only those that changed. A folder
//! is read again when its own time changes, as it does when a package is installed or removed.

use ide_index::{FileList, FileMatch};
use parking_lot::Mutex;
use rayon::prelude::*;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

type Stamp = (Option<SystemTime>, u64);

/// The archives of a set of roots, each with its stamp and the folders listed (`""` = all of it),
/// and the folders among them (nothing listed).
type Key = Vec<(PathBuf, Stamp, Vec<String>)>;

/// The most files listed of one library folder.
const MAX_FOLDER_FILES: usize = 200_000;

/// One per project: the list of its current External Libraries.
pub(crate) type Cache = Mutex<Option<Arc<Lists>>>;

pub(crate) struct Lists {
    key: Key,
    /// Each archive read, with the stamp it was read at; an archive of `key` missing here could not
    /// be read and is tried again by the next query.
    names: HashMap<PathBuf, (Stamp, Arc<[String]>)>,
    files: FileList,
    classes: FileList,
}

/// Up to `limit` other files matching `query`, then up to `limit` `.class` entries: each kind gets its
/// own share, so a filter that drops one kind still finds the other.
pub(crate) fn find(cache: &Cache, roots: &[PathBuf], query: &str, limit: usize) -> Vec<FileMatch> {
    let lists = lists(cache, roots);
    let mut found = ordered(lists.files.find_files(query, limit));
    found.extend(ordered(lists.classes.find_files(query, limit)));
    found
}

/// Archives share entry names (`META-INF/MANIFEST.MF`): those found keep the order of their archives.
fn ordered(mut found: Vec<FileMatch>) -> Vec<FileMatch> {
    found.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| a.rel_path.len().cmp(&b.rel_path.len()))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
            .then_with(|| a.path.cmp(&b.path))
    });
    found
}

fn key(roots: &[PathBuf]) -> Key {
    let mut archives: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
    for root in roots {
        if let Some((archive, dir)) = ide_vfs::split_archive_path(root) {
            archives.entry(archive).or_default().push(dir);
        } else {
            archives.entry(root.clone()).or_default();
        }
    }
    archives
        .into_iter()
        .filter_map(|(archive, mut dirs)| {
            let meta = std::fs::metadata(&archive).ok()?;
            dirs.sort();
            dirs.dedup();
            Some((archive, (meta.modified().ok(), meta.len()), dirs))
        })
        .collect()
}

fn lists(cache: &Cache, roots: &[PathBuf]) -> Arc<Lists> {
    let key = key(roots);
    // Held while building: a second query waits for this list instead of reading every archive again.
    let mut slot = cache.lock();
    let prev = slot.clone();
    if let Some(p) = &prev
        && p.key == key
        && p.names.len() == key.len()
    {
        return p.clone();
    }
    let read: Vec<Option<Arc<[String]>>> = key
        .par_iter()
        .map(|(archive, stamp, dirs)| {
            let kept = prev.as_ref().and_then(|p| p.names.get(archive)).filter(|(s, _)| s == stamp);
            kept.map(|(_, names)| names.clone())
                .or_else(|| if dirs.is_empty() { folder_names(archive) } else { read_names(archive) })
        })
        .collect();
    // Same roots, and the archives that failed still fail: nothing new to list.
    if let Some(p) = &prev
        && p.key == key
        && read.iter().flatten().count() == p.names.len()
    {
        return p.clone();
    }
    let (mut files, mut classes, mut names) = (Vec::new(), Vec::new(), HashMap::new());
    for ((archive, stamp, dirs), read) in key.iter().zip(read) {
        let Some(read) = read else { continue };
        if dirs.is_empty() {
            // Shown with the folder's own name: `gin.go` alone doesn't say which module it is of.
            let folder = archive.file_name().unwrap_or_default().to_string_lossy();
            // A root inside another (`site-packages` in the standard library's folder) lists its own files.
            let nested: Vec<&Path> = key
                .iter()
                .filter_map(|(other, ..)| other.strip_prefix(archive).ok())
                .filter(|rest| !rest.as_os_str().is_empty())
                .collect();
            for name in read.iter().filter(|name| !nested.iter().any(|dir| Path::new(name).starts_with(dir))) {
                files.push((archive.join(name), format!("{folder}/{name}")));
            }
        } else {
            for name in read.iter() {
                let listed = dirs
                    .iter()
                    .any(|d| d.is_empty() || name.strip_prefix(d.as_str()).is_some_and(|rest| rest.starts_with('/')));
                if listed {
                    let entry = (ide_vfs::archive_entry_path(archive, name), name.clone());
                    if is_class(name) { classes.push(entry) } else { files.push(entry) }
                }
            }
        }
        names.insert(archive.clone(), (*stamp, read));
    }
    let built = Arc::new(Lists { key, names, files: FileList::new(files), classes: FileList::new(classes) });
    *slot = Some(built.clone());
    built
}

/// As the editor's `isClassFile`: any letter case.
fn is_class(name: &str) -> bool {
    Path::new(name).extension().is_some_and(|e| e.eq_ignore_ascii_case("class"))
}

fn read_names(archive: &Path) -> Option<Arc<[String]>> {
    let mut names = ide_vfs::archive_file_names(archive).ok()?;
    // Listed through a map: sorted, ties between equal matches don't change from one read to the next.
    names.sort_unstable();
    Some(names.into())
}

/// The files of a library folder, relative to it and with `/`, without compiled Python.
fn folder_names(folder: &Path) -> Option<Arc<[String]>> {
    if !folder.is_dir() {
        return None;
    }
    let mut names: Vec<String> = ignore::WalkBuilder::new(folder)
        .standard_filters(false)
        .filter_entry(|e| !matches!(e.file_name().to_str(), Some("__pycache__" | ".git")))
        .build()
        .flatten()
        .filter(|e| e.file_type().is_some_and(|t| !t.is_dir()))
        .filter_map(|e| {
            let name = e.path().strip_prefix(folder).ok()?.to_str()?;
            Some(if cfg!(windows) { name.replace('\\', "/") } else { name.to_owned() })
        })
        .take(MAX_FOLDER_FILES)
        .collect();
    names.sort_unstable();
    Some(names.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_zip(path: &Path, names: &[&str]) {
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for name in names {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(b"x").unwrap();
        }
        zip.finish().unwrap();
    }

    fn entries(found: &[FileMatch]) -> Vec<String> {
        found.iter().map(|m| PathBuf::from(m.path.clone()).to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn finds_archive_entries_with_class_files_last() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b, src) = (dir.path().join("a.jar"), dir.path().join("b.jar"), dir.path().join("src.zip"));
        write_zip(&a, &["META-INF/MANIFEST.MF", "com/acme/App.class", "app.properties"]);
        write_zip(&b, &["META-INF/MANIFEST.MF", "config/app.yml"]);
        write_zip(&src, &["java.base/java/lang/String.java", "java.sql/java/sql/Date.java"]);
        let cache = Cache::default();
        let roots = vec![
            ide_vfs::archive_root(&a),
            ide_vfs::archive_root(&b),
            ide_vfs::archive_entry_path(&src, "java.base"),
            dir.path().to_path_buf(),
        ];
        let entry =
            |archive: &Path, name: &str| ide_vfs::archive_entry_path(archive, name).to_string_lossy().into_owned();

        // `App.class` is the best match by name, but comes after the other files.
        let found = find(&cache, &roots, "app", 10);
        assert_eq!(
            entries(&found),
            [entry(&a, "app.properties"), entry(&b, "config/app.yml"), entry(&a, "com/acme/App.class")]
        );
        assert_eq!(found[1].rel_path, "config/app.yml");
        // Each kind has its own share of the limit.
        assert_eq!(
            entries(&find(&cache, &roots, "app", 1)),
            [entry(&a, "app.properties"), entry(&a, "com/acme/App.class")]
        );

        // Same entry in two archives: both, in a stable order.
        assert_eq!(
            entries(&find(&cache, &roots, "MANIFEST.MF", 10)),
            [entry(&a, "META-INF/MANIFEST.MF"), entry(&b, "META-INF/MANIFEST.MF")]
        );

        // Only the listed folder of the JDK's sources.
        assert_eq!(entries(&find(&cache, &roots, "String.java", 10)), [entry(&src, "java.base/java/lang/String.java")]);
        assert!(find(&cache, &roots, "Date.java", 10).is_empty());

        // An archive changed on disk is read again.
        write_zip(&b, &["META-INF/MANIFEST.MF", "config/app.yml", "config/banner.txt"]);
        assert_eq!(entries(&find(&cache, &roots, "banner", 10)), [entry(&b, "config/banner.txt")]);
    }

    #[test]
    fn finds_files_of_library_folders() {
        let dir = tempfile::tempdir().unwrap();
        let (python, project) = (dir.path().join("python3.13"), dir.path().join("project"));
        let site = python.join("site-packages");
        for file in ["asyncio/tasks.py", "asyncio/__pycache__/tasks.pyc", "site-packages/celery/tasks.py"] {
            let path = python.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        let cache = Cache::default();
        let roots = vec![python.clone(), site.clone(), project];
        let found = find(&cache, &roots, "tasks", 10);
        let mut shown: Vec<_> = found.iter().map(|m| m.rel_path.as_str()).collect();
        shown.sort_unstable();
        assert_eq!(shown, ["python3.13/asyncio/tasks.py", "site-packages/celery/tasks.py"]);
        assert!(found.iter().any(|m| m.path == site.join("celery").join("tasks.py")));

        // An installed package is found.
        std::fs::create_dir(site.join("redis")).unwrap();
        std::fs::write(site.join("redis").join("client.py"), "").unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        // Set, not left to the new entry: both can fall into the same tick of the clock.
        let mut options = std::fs::File::options();
        #[cfg(not(windows))]
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            options.write(true).custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        }
        options.open(&site).unwrap().set_modified(later).unwrap();
        assert_eq!(find(&cache, &roots, "redis/client", 10).len(), 1);
    }

    #[test]
    fn an_archive_that_could_not_be_read_is_read_again() {
        let dir = tempfile::tempdir().unwrap();
        let (good, jar) = (dir.path().join("good.zip"), dir.path().join("late.jar"));
        write_zip(&good, &["late/Entry.txt"]);
        let bytes = std::fs::read(&good).unwrap();
        let at = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        // Same size and time both times: only a failed read that wasn't kept finds the entry.
        let put = |data: &[u8]| {
            std::fs::write(&jar, data).unwrap();
            std::fs::File::options().write(true).open(&jar).unwrap().set_modified(at).unwrap();
        };
        let cache = Cache::default();
        let roots = vec![ide_vfs::archive_root(&jar)];
        put(&vec![0; bytes.len()]);
        assert!(find(&cache, &roots, "Entry", 10).is_empty());
        put(&bytes);
        assert_eq!(
            entries(&find(&cache, &roots, "Entry", 10)),
            [ide_vfs::archive_entry_path(&jar, "late/Entry.txt").to_string_lossy()]
        );
    }

    #[test]
    fn a_broken_archive_leaves_the_others_read_once() {
        let dir = tempfile::tempdir().unwrap();
        let (good, broken) = (dir.path().join("good.jar"), dir.path().join("broken.jar"));
        write_zip(&good, &["good/Entry.txt"]);
        std::fs::write(&broken, b"not a zip").unwrap();
        let cache = Cache::default();
        let roots = vec![ide_vfs::archive_root(&good), ide_vfs::archive_root(&broken)];
        let first = lists(&cache, &roots);
        let second = lists(&cache, &roots);
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(entries(&find(&cache, &roots, "Entry", 10)).len(), 1);
        write_zip(&broken, &["broken/Other.txt"]);
        let third = lists(&cache, &roots);
        assert!(Arc::ptr_eq(&first.names[&good].1, &third.names[&good].1));
        assert_eq!(entries(&find(&cache, &roots, "Other", 10)).len(), 1);
    }

    #[test]
    fn class_files_in_any_case_come_last() {
        let dir = tempfile::tempdir().unwrap();
        let jar = dir.path().join("a.jar");
        write_zip(&jar, &["App.CLASS", "zz/app.txt"]);
        let cache = Cache::default();
        let found = find(&cache, &[ide_vfs::archive_root(&jar)], "app", 10);
        assert_eq!(found.iter().map(|m| m.rel_path.as_str()).collect::<Vec<_>>(), ["zz/app.txt", "App.CLASS"]);
    }
}
