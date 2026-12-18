//! Finds the folder of a Java package among source roots and library archives.

use crate::archive::{archive_entry_path, split_archive_path};
use parking_lot::Mutex;
use rayon::prelude::*;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::SystemTime;

/// The folders of an archive. Kept apart from the archive cache, which holds a few whole
/// archives: one lookup goes through every jar of the project.
struct Folders {
    stamp: (Option<SystemTime>, u64),
    paths: HashSet<String>,
    /// The module folders of a JDK 9+ `src.zip` (`java.base`), which hold its packages.
    modules: Vec<String>,
}

static FOLDERS: LazyLock<Mutex<HashMap<PathBuf, Arc<Folders>>>> = LazyLock::new(Default::default);

fn folders(archive: &Path) -> Option<Arc<Folders>> {
    let meta = std::fs::metadata(archive).ok().filter(std::fs::Metadata::is_file)?;
    let stamp = (meta.modified().ok(), meta.len());
    if let Some(known) = FOLDERS.lock().get(archive).filter(|f| f.stamp == stamp) {
        return Some(known.clone());
    }
    // Only the central directory is read. A file that is not a zip has no packages.
    let zip = zip::ZipArchive::new(File::open(archive).ok()?).ok()?;
    let mut paths = HashSet::new();
    for name in zip.file_names().flatten() {
        let mut dir = name.trim_start_matches('/');
        while let Some(i) = dir.rfind('/') {
            dir = &dir[..i];
            if !paths.insert(dir.to_owned()) {
                break;
            }
        }
    }
    let jdk_sources = archive.file_name().is_some_and(|n| n.eq_ignore_ascii_case("src.zip"));
    let modules: BTreeSet<&str> =
        paths.iter().filter(|p| jdk_sources && p.contains('.') && !p.contains('/')).map(String::as_str).collect();
    let modules = modules.into_iter().map(str::to_owned).collect();
    let found = Arc::new(Folders { stamp, paths, modules });
    FOLDERS.lock().insert(archive.to_path_buf(), found.clone());
    Some(found)
}

/// The folder of `package` (`/`-separated) below `root`: a folder, or `<archive>!` with an optional entry.
fn dir_in(root: &Path, package: &str) -> Option<PathBuf> {
    let Some((archive, entry)) = split_archive_path(root) else {
        let dir = root.join(package);
        return dir.is_dir().then_some(dir);
    };
    let folders = folders(&archive)?;
    let below = |prefix: &str| if prefix.is_empty() { package.to_owned() } else { format!("{prefix}/{package}") };
    let modules = folders.modules.iter().filter(|_| entry.is_empty()).map(|m| below(m));
    std::iter::once(below(&entry))
        .chain(modules)
        .find(|dir| folders.paths.contains(dir))
        .map(|dir| archive_entry_path(&archive, &dir))
}

/// The folder of the dotted `package` in the first of `roots` that has it. With `within`, a longer
/// package `package` is a prefix of, a root holding that one is preferred: `com` in
/// `com.google.common` is Guava's, not the `com` of whichever jar is listed first.
pub fn find_package_dir(roots: &[PathBuf], package: &str, within: Option<&str>) -> Option<PathBuf> {
    let path = |name: &str| {
        let valid = name.split('.').all(|part| !part.is_empty() && !part.contains(['/', '\\', ':']));
        valid.then(|| name.replace('.', "/"))
    };
    let package = path(package)?;
    let in_library = within.and_then(path).and_then(|within| {
        roots.par_iter().find_first(|root| dir_in(root, &within).is_some()).and_then(|root| dir_in(root, &package))
    });
    in_library.or_else(|| roots.par_iter().find_map_first(|root| dir_in(root, &package)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::{archive_root, tests::write_zip};

    #[test]
    fn finds_packages_in_source_roots_jars_and_the_jdk() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("src");
        std::fs::create_dir_all(src.join("com/acme")).unwrap();
        let jdk = tmp.path().join("src.zip");
        write_zip(
            &jdk,
            &[
                ("java.base/java/util/List.java", ""),
                ("java.logging/java/util/logging/Logger.java", ""),
                ("java.xml/org/w3c/dom/Node.java", ""),
            ],
        );
        let (asm, guava) = (tmp.path().join("asm.jar"), tmp.path().join("guava.jar"));
        write_zip(&asm, &[("com/", ""), ("com/asm/", ""), ("com/asm/A.class", ""), ("a.b/x/B.class", "")]);
        write_zip(&guava, &[("com/google/common/collect/Lists.class", "")]);
        let broken = tmp.path().join("broken.jar");
        std::fs::write(&broken, "not a zip").unwrap();
        let libraries: Vec<PathBuf> = [&broken, &jdk, &asm, &guava].map(|a| archive_root(a)).into();
        let find = |package: &str, within: Option<&str>| find_package_dir(&libraries, package, within);

        assert_eq!(find_package_dir(std::slice::from_ref(&src), "com.acme", None), Some(src.join("com/acme")));
        assert_eq!(find("java.util", None), Some(archive_entry_path(&jdk, "java.base/java/util")));
        assert_eq!(find("java", Some("java.util")), Some(archive_entry_path(&jdk, "java.base/java")));
        assert_eq!(
            find("java.util.logging", Some("java.util.logging")),
            Some(archive_entry_path(&jdk, "java.logging/java/util/logging"))
        );
        assert_eq!(find("java.util", Some("java.util.logging")), find("java.util", None), "the first module wins");
        assert_eq!(find("com", None), Some(archive_entry_path(&asm, "com")));
        assert_eq!(find("com", Some("com.google.common")), Some(archive_entry_path(&guava, "com")));
        assert_eq!(find("com", Some("com.missing")), Some(archive_entry_path(&asm, "com")));
        assert_eq!(find("com.google.missing", None), None);
        assert_eq!(find("x", None), None, "only the JDK's src.zip has module folders");
        assert_eq!(find("", None), None);
        assert_eq!(find("com..asm", None), None);

        // A file opened from the JDK's sources: its own root is the module folder.
        let module = archive_entry_path(&jdk, "java.base");
        assert_eq!(find_package_dir(&[module], "java.util", None), find("java.util", None));

        // A rewritten archive is re-read.
        write_zip(&guava, &[("com/google/gson/Gson.class", "longer than before")]);
        assert_eq!(find("com.google.common", None), None);
        assert_eq!(find("com.google.gson", None), Some(archive_entry_path(&guava, "com/google/gson")));
    }
}
