//! The files of the library archives listed under External Libraries, for the Files tab with
//! non-project items. Each archive's entry names are read once per change on disk; the lists built
//! from them are kept for the last few sets of roots.

use ide_index::{FileList, FileMatch};
use parking_lot::Mutex;
use rayon::prelude::*;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::SystemTime;

type Stamp = (Option<SystemTime>, u64);

/// The archives of a set of roots, each with its stamp and the folders listed (`""` = all of it).
type Key = Vec<(PathBuf, Stamp, Vec<String>)>;

struct Lists {
    key: Key,
    files: FileList,
    classes: FileList,
}

/// Sets of roots kept, most recently used first: one per open project, with room for a change.
const KEPT: usize = 4;

static LISTS: LazyLock<Mutex<Vec<Arc<Lists>>>> = LazyLock::new(Default::default);
/// Each archive's file entries, with the stamp they were read at.
type Names = HashMap<PathBuf, (Stamp, Arc<[String]>)>;
static NAMES: LazyLock<Mutex<Names>> = LazyLock::new(Default::default);

/// Up to `limit` other files matching `query`, then up to `limit` `.class` entries: each kind gets its
/// own share, so a filter that drops one kind still finds the other.
pub(crate) fn find(roots: &[PathBuf], query: &str, limit: usize) -> Vec<FileMatch> {
    let lists = lists(roots);
    let mut found = lists.files.find_files(query, limit);
    found.extend(lists.classes.find_files(query, limit));
    found
}

fn lists(roots: &[PathBuf]) -> Arc<Lists> {
    let mut archives: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
    for root in roots {
        if let Some((archive, dir)) = ide_vfs::split_archive_path(root) {
            archives.entry(archive).or_default().push(dir);
        }
    }
    let key: Key = archives
        .into_iter()
        .filter_map(|(archive, mut dirs)| {
            let meta = std::fs::metadata(&archive).ok()?;
            dirs.sort();
            dirs.dedup();
            Some((archive, (meta.modified().ok(), meta.len()), dirs))
        })
        .collect();
    // Held while building, so a second query waits for this list instead of reading every archive again.
    let mut kept = LISTS.lock();
    if let Some(i) = kept.iter().position(|l| l.key == key) {
        let hit = kept.remove(i);
        kept.insert(0, hit.clone());
        return hit;
    }
    let names: Vec<Option<Arc<[String]>>> = key.par_iter().map(|(archive, stamp, _)| names(archive, *stamp)).collect();
    // An archive that couldn't be read is tried again by the next query.
    let complete = names.iter().all(Option::is_some);
    let (mut files, mut classes) = (Vec::new(), Vec::new());
    for ((archive, _, dirs), names) in key.iter().zip(&names) {
        for name in names.iter().flat_map(|n| n.iter()) {
            let listed = dirs
                .iter()
                .any(|d| d.is_empty() || name.strip_prefix(d.as_str()).is_some_and(|rest| rest.starts_with('/')));
            if listed {
                let entry = (ide_vfs::archive_entry_path(archive, name), name.clone());
                if name.ends_with(".class") { classes.push(entry) } else { files.push(entry) }
            }
        }
    }
    let built = Arc::new(Lists { key, files: FileList::new(files), classes: FileList::new(classes) });
    if complete {
        kept.insert(0, built.clone());
        kept.truncate(KEPT);
    }
    NAMES.lock().retain(|archive, _| kept.iter().any(|l| l.key.iter().any(|(a, ..)| a == archive)));
    built
}

/// The file entries of `archive`, read again only when it changed on disk.
fn names(archive: &Path, stamp: Stamp) -> Option<Arc<[String]>> {
    if let Some((s, names)) = NAMES.lock().get(archive)
        && *s == stamp
    {
        return Some(names.clone());
    }
    let mut names = ide_vfs::archive_file_names(archive).ok()?;
    // Listed through a map: sorted, ties between equal matches don't change from one read to the next.
    names.sort_unstable();
    let names: Arc<[String]> = names.into();
    NAMES.lock().insert(archive.to_path_buf(), (stamp, names.clone()));
    Some(names)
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
        let roots = vec![
            ide_vfs::archive_root(&a),
            ide_vfs::archive_root(&b),
            ide_vfs::archive_entry_path(&src, "java.base"),
            dir.path().to_path_buf(),
        ];
        let entry =
            |archive: &Path, name: &str| ide_vfs::archive_entry_path(archive, name).to_string_lossy().into_owned();

        // `App.class` is the best match by name, but comes after the other files.
        let found = find(&roots, "app", 10);
        assert_eq!(
            entries(&found),
            [entry(&a, "app.properties"), entry(&b, "config/app.yml"), entry(&a, "com/acme/App.class")]
        );
        assert_eq!(found[1].rel_path, "config/app.yml");
        // Each kind has its own share of the limit.
        assert_eq!(entries(&find(&roots, "app", 1)), [entry(&a, "app.properties"), entry(&a, "com/acme/App.class")]);

        // Same entry in two archives: both, in a stable order.
        assert_eq!(
            entries(&find(&roots, "MANIFEST.MF", 10)),
            [entry(&a, "META-INF/MANIFEST.MF"), entry(&b, "META-INF/MANIFEST.MF")]
        );

        // Only the listed folder of the JDK's sources.
        assert_eq!(entries(&find(&roots, "String.java", 10)), [entry(&src, "java.base/java/lang/String.java")]);
        assert!(find(&roots, "Date.java", 10).is_empty());

        // An archive changed on disk is read again.
        write_zip(&b, &["META-INF/MANIFEST.MF", "config/app.yml", "config/banner.txt"]);
        assert_eq!(entries(&find(&roots, "banner", 10)), [entry(&b, "config/banner.txt")]);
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
        let roots = vec![ide_vfs::archive_root(&jar)];
        put(&vec![0; bytes.len()]);
        assert!(find(&roots, "Entry", 10).is_empty());
        put(&bytes);
        assert_eq!(
            entries(&find(&roots, "Entry", 10)),
            [ide_vfs::archive_entry_path(&jar, "late/Entry.txt").to_string_lossy()]
        );
    }
}
