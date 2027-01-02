//! `workspace/didChangeWatchedFiles` registrations: which changes on disk a
//! server asked to hear of (its globs, relative patterns and change kinds).

use crate::uri;
use globset::{Glob, GlobBuilder, GlobMatcher, GlobSet, GlobSetBuilder};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

/// `FileChangeType`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Change {
    Created = 1,
    Changed = 2,
    Deleted = 3,
}

impl Change {
    /// The `WatchKind` bit.
    fn kind_bit(self) -> u64 {
        match self {
            Self::Created => 1,
            Self::Changed => 2,
            Self::Deleted => 4,
        }
    }
}

/// A registration's watchers that share a base, kind and form, matched as one set: jdtls registers
/// a few per Maven module, and a path outside them would be checked against each in turn.
struct Watchers {
    /// Relative pattern's base; `None` for a plain glob, matched below the server's root.
    base: Option<PathBuf>,
    /// A plain glob that is an absolute path pattern.
    absolute: bool,
    kind: u64,
    globs: Globs,
}

enum Globs {
    /// A lone glob matches faster without a set around it.
    One(GlobMatcher),
    Set(GlobSet),
}

impl Globs {
    fn is_match(&self, path: &Path) -> bool {
        match self {
            Self::One(glob) => glob.is_match(path),
            Self::Set(set) => set.is_match(path),
        }
    }
}

/// A server's registrations, by registration id.
#[derive(Default)]
pub struct FileWatchers(BTreeMap<String, Vec<Watchers>>);

impl FileWatchers {
    pub fn register(&mut self, id: &str, options: Option<&Value>) {
        let mut parsed: Vec<(Option<PathBuf>, bool, u64, Glob)> = options
            .and_then(|o| o.get("watchers"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(parse)
            .collect();
        // Each watcher's group: the first watcher with the same base, form and kind. Groups keep
        // that order, since `wants` tries them in turn.
        fn key(w: &(Option<PathBuf>, bool, u64, Glob)) -> (Option<&Path>, bool, u64) {
            (w.0.as_deref(), w.1, w.2)
        }
        // Registrations are mostly a few watchers: those need no allocation here.
        const FEW: usize = 32;
        let n = parsed.len();
        let (mut few_group, mut group_heap) = ([0; FEW], Vec::new());
        let group: &mut [usize] = if n <= FEW {
            &mut few_group[..n]
        } else {
            group_heap.resize(n, 0);
            &mut group_heap
        };
        if n <= FEW {
            for i in 0..n {
                group[i] = parsed[..i].iter().position(|w| key(w) == key(&parsed[i])).unwrap_or(i);
            }
        } else {
            let mut index = HashMap::with_capacity(n);
            for (i, w) in parsed.iter().enumerate() {
                group[i] = *index.entry(key(w)).or_insert(i);
            }
        }
        // The next watcher of the same group, if any group has more than one.
        let mut next = Vec::new();
        if group.iter().enumerate().any(|(i, g)| *g != i) {
            next = vec![usize::MAX; n];
            let mut tail: Vec<usize> = (0..n).collect();
            for (i, &g) in group.iter().enumerate().filter(|(i, g)| *g != i) {
                next[tail[g]] = i;
                tail[g] = i;
            }
        }
        let mut watchers = Vec::with_capacity(parsed.len());
        for i in (0..parsed.len()).filter(|&i| group[i] == i) {
            let members = std::iter::successors(Some(i), |&m| next.get(m).copied().filter(|&n| n != usize::MAX));
            let (mut base, absolute, kind) = (parsed[i].0.take(), parsed[i].1, parsed[i].2);
            if next.get(i).is_some_and(|&n| n != usize::MAX) {
                let mut set = GlobSetBuilder::new();
                members.clone().for_each(|m| _ = set.add(parsed[m].3.clone()));
                if let Ok(set) = set.build() {
                    watchers.push(Watchers { base, absolute, kind, globs: Globs::Set(set) });
                    continue;
                }
            }
            // A set too large to compile is matched glob by glob.
            let mut members = members.peekable();
            while let Some(m) = members.next() {
                let globs = Globs::One(parsed[m].3.compile_matcher());
                let base = if members.peek().is_some() { base.clone() } else { base.take() };
                watchers.push(Watchers { base, absolute, kind, globs });
            }
        }
        self.0.insert(id.to_owned(), watchers);
    }

    pub fn unregister(&mut self, id: &str) {
        self.0.remove(id);
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Whether a server rooted at `root` wants to hear of `change` to `path`.
    pub fn wants(&self, root: &Path, path: &Path, change: Change) -> bool {
        self.0.values().flatten().any(|w| {
            if w.kind & change.kind_bit() == 0 {
                return false;
            }
            match &w.base {
                Some(base) => path.strip_prefix(base).is_ok_and(|rel| w.globs.is_match(rel)),
                None if w.absolute => w.globs.is_match(path),
                None => path.strip_prefix(root).is_ok_and(|rel| w.globs.is_match(rel)),
            }
        })
    }

    /// Bases of relative patterns, which may lie outside the project (a virtualenv's
    /// `site-packages`, a path dependency): the client watches them for the server.
    pub fn bases(&self) -> impl Iterator<Item = &Path> {
        self.0.values().flatten().filter_map(|w| w.base.as_deref())
    }
}

fn parse(watcher: &Value) -> Option<(Option<PathBuf>, bool, u64, Glob)> {
    let kind = watcher.get("kind").and_then(Value::as_u64).unwrap_or(7);
    let (base, pattern) = match watcher.get("globPattern")? {
        Value::String(p) => (None, p.as_str()),
        relative => {
            let base = relative.get("baseUri")?;
            // A `WorkspaceFolder` or a URI.
            let base = base.get("uri").unwrap_or(base).as_str()?;
            let base = uri::uri_to_path(base)?;
            // Changes are reported for canonical paths (`/tmp` is `/private/tmp` on macOS).
            (Some(ide_core::canonicalize(&base).unwrap_or(base)), relative.get("pattern")?.as_str()?)
        }
    };
    let glob = GlobBuilder::new(pattern).literal_separator(true).build().ok()?;
    let absolute = base.is_none() && Path::new(pattern).is_absolute();
    Some((base, absolute, kind, glob))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn watchers(list: Value) -> FileWatchers {
        let mut w = FileWatchers::default();
        w.register("1", Some(&json!({ "watchers": list })));
        w
    }

    #[test]
    fn matches_globs_relative_patterns_and_kinds() {
        let root = Path::new("/p");
        let venv = uri::path_to_uri(Path::new("/opt/venv/lib/site-packages"));
        let w = watchers(json!([
            { "globPattern": "**/*.{go,mod,sum}" },
            { "globPattern": "**/pyrightconfig.json", "kind": 2 },
            { "globPattern": { "baseUri": venv, "pattern": "**" } },
            { "globPattern": { "baseUri": { "uri": uri::path_to_uri(Path::new("/shared")), "name": "s" }, "pattern": "*.toml" } },
        ]));
        let cases = [
            ("/p/go.mod", Change::Changed, true),
            ("/p/sub/main.go", Change::Created, true),
            ("/elsewhere/main.go", Change::Created, false),
            ("/p/pyrightconfig.json", Change::Changed, true),
            ("/p/pyrightconfig.json", Change::Created, false),
            ("/opt/venv/lib/site-packages/idna/__init__.py", Change::Created, true),
            ("/opt/venv/lib/site-packages", Change::Deleted, true),
            ("/shared/Cargo.toml", Change::Changed, true),
            ("/shared/nested/Cargo.toml", Change::Changed, false),
            ("/p/readme.md", Change::Changed, false),
        ];
        for (path, change, expected) in cases {
            assert_eq!(w.wants(root, Path::new(path), change), expected, "{path} {change:?}");
        }
        let mut bases: Vec<_> = w.bases().collect();
        bases.sort();
        assert_eq!(bases, [Path::new("/opt/venv/lib/site-packages"), Path::new("/shared")]);
    }

    // The absolute globs are Unix paths.
    #[cfg(unix)]
    #[test]
    fn matches_watchers_that_share_a_kind_and_base_as_one_set() {
        let root = Path::new("/p");
        // jdtls's shape: shared globs, then one absolute glob and one deletion pattern per module.
        let mut list = vec![
            json!({ "globPattern": "**/*.java" }),
            json!({ "globPattern": "**/pom.xml" }),
            json!({ "globPattern": "**/*.gradle" }),
        ];
        // Enough patterns elsewhere that groups are looked up by hash.
        let elsewhere =
            (0..40).map(|i| json!({ "globPattern": { "baseUri": format!("file:///q/{i}"), "pattern": "**" } }));
        let list_long: Vec<Value> = list.iter().cloned().chain(elsewhere).collect();
        let rest = json!([
            { "globPattern": "/p/a/**/src/**" },
            { "globPattern": "/p/b/**/src/**" },
            { "globPattern": { "baseUri": uri::path_to_uri(root), "pattern": "a" }, "kind": 4 },
            { "globPattern": { "baseUri": uri::path_to_uri(root), "pattern": "b" }, "kind": 4 },
            { "globPattern": { "baseUri": uri::path_to_uri(Path::new("/p/a")), "pattern": "*.md" } },
            { "globPattern": { "baseUri": uri::path_to_uri(Path::new("/p/b")), "pattern": "*.txt" } },
        ]);
        list.extend(rest.as_array().unwrap().iter().cloned());
        let long = list_long.into_iter().chain(rest.as_array().unwrap().iter().cloned()).collect::<Vec<_>>();
        let cases = [
            ("/p/a/src/Main.java", Change::Changed, true),
            ("/p/b/pom.xml", Change::Changed, true),
            ("/p/b/build.gradle", Change::Changed, true),
            ("/p/b/src/main/resources/app.xml", Change::Created, true),
            ("/p/c/src/main/resources/app.xml", Change::Created, false),
            ("/p/b/docs/readme.txt", Change::Changed, false),
            ("/p/b", Change::Deleted, true),
            ("/p/b", Change::Created, false),
            ("/p/c", Change::Deleted, false),
            // Relative patterns only match below their own base.
            ("/p/a/notes.md", Change::Changed, true),
            ("/p/b/notes.md", Change::Changed, false),
            ("/p/b/notes.txt", Change::Changed, true),
            ("/p/a/notes.txt", Change::Changed, false),
        ];
        for w in [watchers(Value::Array(list)), watchers(Value::Array(long))] {
            for (path, change, expected) in cases {
                assert_eq!(w.wants(root, Path::new(path), change), expected, "{path} {change:?}");
            }
        }
    }

    #[test]
    fn unregistering_drops_the_watchers() {
        let mut w = watchers(json!([{ "globPattern": "**" }]));
        assert!(w.wants(Path::new("/p"), Path::new("/p/a"), Change::Created));
        w.unregister("1");
        assert!(w.is_empty());
        assert!(!w.wants(Path::new("/p"), Path::new("/p/a"), Change::Created));
    }
}
