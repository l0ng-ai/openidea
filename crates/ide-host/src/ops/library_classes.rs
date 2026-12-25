//! Which library archives have a class. Resolving one constant asks every archive of the project, and
//! listing an archive reads all of its directory, so each project keeps the names at the archive's stamp.

use parking_lot::Mutex;
use rayon::prelude::*;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

type Stamp = (Option<SystemTime>, u64);

/// The sorted hashes of each archive's `.class` entries; empty for an archive that could not be read.
pub(crate) type Cache = Mutex<HashMap<PathBuf, (Stamp, Arc<[u64]>)>>;

/// Those of `archives` that may have `entry` (`com/acme/Api.class`), in their order.
pub(crate) fn having<'a>(cache: &Cache, archives: &'a [PathBuf], entry: &str) -> Vec<&'a Path> {
    let wanted = hash(entry);
    let stamped: Vec<(&Path, Stamp)> = archives
        .iter()
        .filter_map(|archive| {
            let meta = std::fs::metadata(archive).ok()?;
            Some((archive.as_path(), (meta.modified().ok(), meta.len())))
        })
        .collect();
    // Held while reading: lookups that arrive together read each archive once.
    let mut known = cache.lock();
    let changed: Vec<&(&Path, Stamp)> =
        stamped.iter().filter(|(archive, stamp)| known.get(*archive).is_none_or(|(s, _)| s != stamp)).collect();
    if !changed.is_empty() {
        let read: Vec<_> =
            changed.par_iter().map(|(archive, stamp)| (archive.to_path_buf(), (*stamp, classes(archive)))).collect();
        known.extend(read);
        let current: std::collections::HashSet<&Path> = stamped.iter().map(|(archive, _)| *archive).collect();
        known.retain(|archive, _| current.contains(archive.as_path()));
    }
    stamped
        .iter()
        .map(|(archive, _)| *archive)
        .filter(|archive| known.get(*archive).is_some_and(|(_, classes)| classes.binary_search(&wanted).is_ok()))
        .collect()
}

fn classes(archive: &Path) -> Arc<[u64]> {
    let names = ide_vfs::archive_file_names(archive).unwrap_or_default();
    let mut hashes: Vec<u64> = names.iter().filter(|name| name.ends_with(".class")).map(|name| hash(name)).collect();
    hashes.sort_unstable();
    hashes.into()
}

fn hash(name: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    name.hash(&mut hasher);
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_jar(path: &Path, names: &[&str]) {
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for name in names {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(b"x").unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn an_archive_is_listed_once_until_it_changes() {
        let dir = tempfile::tempdir().unwrap();
        let [a, b, broken, missing] = ["a.jar", "b.jar", "broken.jar", "missing.jar"].map(|n| dir.path().join(n));
        write_jar(&a, &["com/acme/Api.class", "com/acme/api.txt"]);
        write_jar(&b, &["com/acme/Api.class", "com/acme/Other.class"]);
        std::fs::write(&broken, "not a zip").unwrap();
        let archives = [b.clone(), missing, broken.clone(), a.clone()];
        let cache = Cache::default();

        assert_eq!(having(&cache, &archives, "com/acme/Api.class"), [&b, &a]);
        assert!(having(&cache, &archives, "com/acme/Gone.class").is_empty());
        let listed = |archive: &Path| cache.lock()[archive].1.clone();
        let (first, failed) = (listed(&a), listed(&broken));
        assert_eq!(having(&cache, &archives, "com/acme/Other.class"), [&b]);
        assert!(Arc::ptr_eq(&first, &listed(&a)) && Arc::ptr_eq(&failed, &listed(&broken)));

        write_jar(&a, &["com/acme/Api.class", "com/acme/Other.class", "com/acme/New.class"]);
        assert_eq!(having(&cache, &archives, "com/acme/New.class"), [&a]);
        assert_eq!(having(&cache, &archives, "com/acme/Other.class"), [&b, &a]);

        // An archive the project no longer uses is dropped with the next change.
        write_jar(&b, &["com/acme/Other.class"]);
        assert_eq!(having(&cache, &archives[..1], "com/acme/Other.class"), [&b]);
        assert_eq!(cache.lock().len(), 1);
    }
}
