//! Finds the folder of a Java package among source roots and library archives.

use crate::archive::{archive_entry_path, open_zip, split_archive_path, zip_folders};
use parking_lot::Mutex;
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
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
    // A file that is not a zip has no packages.
    let paths = zip_folders(&mut open_zip(File::open(archive).ok()?).ok()?);
    let jdk_sources = archive.file_name().is_some_and(|n| n.eq_ignore_ascii_case("src.zip"));
    let mut modules = if jdk_sources { top(&paths) } else { Vec::new() };
    modules.retain(|dir| dir.contains('.'));
    let found = Arc::new(Folders { stamp, paths, modules });
    FOLDERS.lock().insert(archive.to_path_buf(), found.clone());
    Some(found)
}

/// The top-level folders of the zip at `archive`, sorted; none when it can't be read.
/// Doesn't open it for browsing: a JDK's `src.zip` takes about 10 MB in the archive cache.
pub fn archive_top_folders(archive: &Path) -> Vec<String> {
    folders(archive).map(|f| top(&f.paths)).unwrap_or_default()
}

fn top(paths: &HashSet<String>) -> Vec<String> {
    let mut top: Vec<String> = paths.iter().filter(|dir| !dir.contains('/')).cloned().collect();
    top.sort();
    top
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
    fn folders_are_those_the_browsed_archive_has() {
        let tmp = tempfile::tempdir().unwrap();
        let zip = tmp.path().join("src.zip");
        let listed = || {
            let found = folders(&zip).map(|f| f.paths.clone()).unwrap_or_default();
            let browsed = crate::archive::archive_tree(&zip, "").unwrap_or_default();
            assert_eq!(found, browsed.into_iter().filter(|e| e.dir).map(|e| e.path).collect());
            archive_top_folders(&zip)
        };
        // Damages the files' own headers; the central directory still names them.
        let damage = |files: &[&str]| {
            let mut bytes = std::fs::read(&zip).unwrap();
            for name in files {
                let at = bytes.windows(name.len()).position(|w| w == name.as_bytes()).unwrap();
                bytes[at - 30] = b'X';
            }
            std::fs::write(&zip, bytes).unwrap();
        };
        assert!(listed().is_empty(), "missing");
        write_zip(
            &zip,
            &[
                ("java.base/java/lang/Object.java", ""),
                ("java.base/module-info.java", ""),
                ("Com/Acme/A.java", ""),
                ("com/acme/A.java", ""),
                ("empty/below/", ""),
                ("win\\pkg\\B.java", ""),
                ("./dot/C.java", ""),
                ("/abs/D.java", ""),
                ("up/../E.java", ""),
                ("README", ""),
            ],
        );
        assert_eq!(listed(), ["Com", "abs", "com", "dot", "empty", "java.base", "win"]);

        write_zip(&zip, &[("gone/A.java", ""), ("kept/deep/A.java", ""), ("kept/A.java", ""), ("kept/B.java", "")]);
        damage(&["gone/A.java", "kept/deep/A.java", "kept/A.java"]);
        assert_eq!(listed(), ["kept"]);

        // A package only a damaged entry names doesn't hide the one of another jar.
        let (damaged, jar) = (tmp.path().join("a.jar"), tmp.path().join("b.jar"));
        write_zip(&zip, &[("com/acme/A.class", ""), ("other/Z.class", "")]);
        damage(&["com/acme/A.class"]);
        std::fs::copy(&zip, &damaged).unwrap();
        write_zip(&jar, &[("com/acme/B.class", "")]);
        let roots = [archive_root(&damaged), archive_root(&jar)];
        assert_eq!(find_package_dir(&roots, "com.acme", None), Some(archive_entry_path(&jar, "com/acme")));

        std::fs::write(&zip, "not a zip").unwrap();
        assert!(listed().is_empty());
    }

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
