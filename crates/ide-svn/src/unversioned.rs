//! What an unversioned folder holds, as IntelliJ's Changes view lists it
//! (`SvnRecursiveStatusWalker`): `svn status` names only the folder. The folder is walked here,
//! leaving out what `svn add` would: names `global-ignores` or an inherited `svn:global-ignores`
//! match, and other checkouts. (`svn:ignore` is a folder's own property, so it covers nothing
//! inside a folder that has none yet.)

use crate::cli::{args, target};
use crate::workspace::WorkingCopy;
use crate::xml;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ide_core::IdeResult;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// A folder holding more than this stays one row in the Changes view (a `node_modules` nobody
/// ignored): listing it would be read again at every refresh.
pub(crate) const LISTED_LIMIT: usize = 20_000;

/// svn's own default `global-ignores`, in force while the configuration does not set one.
const DEFAULT_GLOBAL_IGNORES: &str = "*.o *.lo *.la *.al .libs *.so *.so.[0-9]* *.a *.pyc *.pyo __pycache__ \
     *.rej *~ #*# .#* .*.swp .DS_Store [Tt]humbs.db";

/// Another version control system's folder, or svn's own.
const REPOSITORY_DIRS: [&str; 3] = [".svn", ".git", ".hg"];

/// The file and folder names svn skips when it adds a folder.
pub(crate) struct Ignores(GlobSet);

impl Ignores {
    pub(crate) fn new<'a>(patterns: impl IntoIterator<Item = &'a str>) -> Self {
        let mut set = GlobSetBuilder::new();
        for pattern in patterns {
            // `{` is a plain character to svn (`fnmatch`), an alternation to globset.
            let pattern = pattern.replace('{', "\\{").replace('}', "\\}");
            if let Ok(glob) = GlobBuilder::new(&pattern).backslash_escape(true).literal_separator(true).build() {
                set.add(glob);
            }
        }
        Self(set.build().unwrap_or_else(|_| GlobSet::empty()))
    }

    pub(crate) fn matches(&self, name: &OsStr) -> bool {
        self.0.is_match(Path::new(name))
    }
}

/// `global-ignores` of the configuration folder `dir` (`None` = the user's own).
fn config_global_ignores(dir: Option<&Path>) -> String {
    let dir = dir.map(Path::to_path_buf).or_else(|| {
        if cfg!(windows) {
            std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("Subversion"))
        } else {
            std::env::var_os("HOME").map(|d| PathBuf::from(d).join(".subversion"))
        }
    });
    let config = dir.and_then(|d| std::fs::read_to_string(d.join("config")).ok()).unwrap_or_default();
    global_ignores_in(&config).unwrap_or_else(|| DEFAULT_GLOBAL_IGNORES.to_owned())
}

/// The `[miscellany] global-ignores` value of a configuration file, with the indented lines
/// that continue it; `None` when it is not set.
fn global_ignores_in(config: &str) -> Option<String> {
    let mut miscellany = false;
    let mut value: Option<String> = None;
    for line in config.lines() {
        if line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if let Some(found) = &mut value {
            if line.starts_with([' ', '\t']) && !line.trim().is_empty() {
                found.push(' ');
                found.push_str(line.trim());
                continue;
            }
            return value;
        }
        if let Some(section) = line.trim().strip_prefix('[') {
            miscellany = section.trim_end_matches(']').trim() == "miscellany";
        } else if miscellany
            && let Some((key, rest)) = line.split_once(['=', ':'])
            && key.trim() == "global-ignores"
        {
            value = Some(rest.trim().to_owned());
        }
    }
    value
}

/// The files below `dir`, and the folders that have none (as paths, `true` for a folder), sorted.
/// Symbolic links are files and are not followed. `None` past `limit`.
pub(crate) fn walk(dir: &Path, ignores: &Ignores, limit: usize) -> Option<Vec<(PathBuf, bool)>> {
    let mut found = Vec::new();
    let mut folders = vec![dir.to_path_buf()];
    while let Some(folder) = folders.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        let mut empty = true;
        for entry in entries.flatten() {
            let (name, path) = (entry.file_name(), entry.path());
            let is_dir = entry.file_type().is_ok_and(|t| t.is_dir());
            let repository = is_dir
                && (REPOSITORY_DIRS.iter().any(|r| name == *r)
                    || REPOSITORY_DIRS.iter().any(|r| path.join(r).exists()));
            if repository || ignores.matches(&name) {
                continue;
            }
            empty = false;
            if is_dir {
                folders.push(path);
            } else {
                found.push((path, false));
            }
        }
        if empty && folder != dir {
            found.push((folder, true));
        }
        if found.len() + folders.len() > limit {
            return None;
        }
    }
    found.sort();
    Some(found)
}

impl WorkingCopy {
    /// The ignores in force below the versioned folder `dir`: the configuration's and the
    /// `svn:global-ignores` set on it or above it.
    pub(crate) fn global_ignores(&self, dir: &Path) -> IdeResult<Ignores> {
        let out = self.run(
            &[args(["propget", "--show-inherited-props", "--xml", "svn:global-ignores"]), vec![target(dir)]].concat(),
        )?;
        let root = xml::parse(&out)?;
        let inherited: Vec<String> = root
            .all("target")
            .flat_map(|t| t.all("inherited_property").chain(t.all("property")))
            .map(|p| p.text.clone())
            .collect();
        let config = config_global_ignores(self.context().settings().config_dir.as_deref());
        Ok(Ignores::new(
            config
                .split_whitespace()
                .chain(inherited.iter().flat_map(|v| v.lines()).map(str::trim))
                .filter(|p| !p.is_empty()),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_global_ignores_from_the_configuration() {
        let config = "[helpers]\nglobal-ignores = no\n[miscellany]\n# global-ignores = *.x\nglobal-ignores = *.a b?\n  *.c\n\nenable-auto-props = yes\n";
        assert_eq!(global_ignores_in(config).as_deref(), Some("*.a b? *.c"));
        assert_eq!(global_ignores_in("[miscellany]\nglobal-ignores =\n").as_deref(), Some(""));
        assert_eq!(global_ignores_in("[miscellany]\n# global-ignores = *.o\n"), None);
        assert_eq!(global_ignores_in(""), None);
    }

    #[test]
    fn matches_names_as_svn_does() {
        let ignores = Ignores::new(DEFAULT_GLOBAL_IGNORES.split_whitespace().chain(["a{b}"]));
        for name in ["x.o", "lib.so.1", "__pycache__", "a~", "#a#", ".#a", ".a.swp", ".DS_Store", "thumbs.db", "a{b}"] {
            assert!(ignores.matches(OsStr::new(name)), "{name}");
        }
        for name in ["x.O", "lib.so.x", "o", "a.java", "node_modules", "ab"] {
            assert!(!ignores.matches(OsStr::new(name)), "{name}");
        }
    }

    #[test]
    fn walks_files_and_empty_folders_and_gives_up_past_the_limit() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        for d in ["a/b", "empty", "only-ignored", "nested/.git", "__pycache__"] {
            std::fs::create_dir_all(dir.join(d)).unwrap();
        }
        for f in ["z.txt", "a/b/c.txt", "a/x.pyc", "only-ignored/y.o", "nested/f.txt", "__pycache__/c"] {
            std::fs::write(dir.join(f), "").unwrap();
        }
        let ignores = Ignores::new(DEFAULT_GLOBAL_IGNORES.split_whitespace());
        let found = walk(dir, &ignores, 10).unwrap();
        let found: Vec<(String, bool)> = found
            .iter()
            .map(|(p, d)| (p.strip_prefix(dir).unwrap().to_string_lossy().replace('\\', "/"), *d))
            .collect();
        assert_eq!(
            found,
            [
                ("a/b/c.txt".to_owned(), false),
                ("empty".to_owned(), true),
                ("only-ignored".to_owned(), true),
                ("z.txt".to_owned(), false)
            ]
        );
        assert_eq!(walk(dir, &ignores, 2), None);
    }
}
