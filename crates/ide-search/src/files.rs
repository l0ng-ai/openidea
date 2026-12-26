//! The files of a search scope, for analyses that read whole files
//! (Inspect Code, Locate Duplicates, Structural Search).

use crate::engine::{reads_parent_ignore_files, rel_path, roots, walk_files, walk_rules};
use crate::{FileMask, PathFilter, SearchScope};
use ide_core::{CancellationToken, IdeResult};
use ignore::WalkState;
use std::path::PathBuf;
use std::sync::mpsc;

/// How many files a walker thread buffers before sending them to the collector.
const BATCH: usize = 256;

/// A file in a scope with its `/`-separated project-relative path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScopeFile {
    pub path: PathBuf,
    pub rel_path: String,
}

/// Lists the files of `scope` under `root` the way Find in Files walks them
/// (ignored folders and `.git` skipped; ignored and hidden files kept), filtered by
/// `mask` and `filter`, sorted by relative path. Explicitly listed files are
/// kept even when they do not exist on disk (unsaved buffers). Returns what was
/// found so far when cancelled.
pub fn scope_files(
    root: &std::path::Path,
    scope: &SearchScope,
    mask: &FileMask,
    filter: Option<PathFilter<'_>>,
    cancel: &CancellationToken,
) -> IdeResult<Vec<ScopeFile>> {
    let pattern = scope.pattern()?;
    let keep = |rel: &str, path: &std::path::Path| {
        mask.matches(rel) && pattern.as_ref().is_none_or(|p| p.matches(rel)) && filter.is_none_or(|f| f(rel, path))
    };
    let mut files = Vec::new();
    let mut on_disk = Vec::new();
    for path in roots(root, scope)? {
        if !path.exists() && matches!(scope, SearchScope::Files { .. }) {
            let rel = rel_path(root, &path);
            if keep(&rel, &path) {
                files.push(ScopeFile { path, rel_path: rel });
            }
        } else {
            on_disk.push(path);
        }
    }
    let (tx, rx) = mpsc::channel::<Vec<ScopeFile>>();
    let read_parent_ignore_files = reads_parent_ignore_files(scope, &on_disk);
    let start = on_disk.first().filter(|_| !matches!(scope, SearchScope::Files { .. }));
    let rules = start.map(|start| walk_rules(root, start, read_parent_ignore_files, &[]));
    walk_files(
        &on_disk,
        true,
        read_parent_ignore_files,
        rules.as_ref(),
        &|path| cancel.is_cancelled() || mask.has_directory_exclusions() && mask.excludes_dir(&rel_path(root, path)),
        || {
            let keep = &keep;
            let mut batch = Batch { tx: tx.clone(), files: Vec::with_capacity(BATCH) };
            Box::new(move |path| {
                if cancel.is_cancelled() {
                    return WalkState::Quit;
                }
                let rel = rel_path(root, path);
                if keep(&rel, path) {
                    batch.files.push(ScopeFile { path: path.to_path_buf(), rel_path: rel });
                    if batch.files.len() >= BATCH && batch.tx.send(std::mem::take(&mut batch.files)).is_err() {
                        return WalkState::Quit;
                    }
                }
                WalkState::Continue
            })
        },
    );
    drop(tx);
    for batch in rx {
        files.extend(batch);
    }
    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    files.dedup_by(|a, b| a.path == b.path);
    Ok(files)
}

/// Per-walker-thread buffer; the remainder is sent when the walker drops the visitor.
struct Batch {
    tx: mpsc::Sender<Vec<ScopeFile>>,
    files: Vec<ScopeFile>,
}

impl Drop for Batch {
    fn drop(&mut self) {
        if !self.files.is_empty() {
            let _ = self.tx.send(std::mem::take(&mut self.files));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src/sub")).unwrap();
        std::fs::create_dir_all(root.join("ignored")).unwrap();
        std::fs::write(root.join(".gitignore"), "ignored/\n").unwrap();
        std::fs::write(root.join("src/a.rs"), "a").unwrap();
        std::fs::write(root.join("src/sub/b.rs"), "b").unwrap();
        std::fs::write(root.join("src/c.txt"), "c").unwrap();
        std::fs::write(root.join("ignored/d.rs"), "d").unwrap();
        dir
    }

    fn rels(files: &[ScopeFile]) -> Vec<&str> {
        files.iter().map(|f| f.rel_path.as_str()).collect()
    }

    #[test]
    fn project_scope_skips_ignored_folders_and_honours_masks() {
        let dir = tree();
        let none = FileMask::new(&[], &[]).unwrap();
        let cancel = CancellationToken::new();
        let all = scope_files(dir.path(), &SearchScope::Project, &none, None, &cancel).unwrap();
        assert_eq!(rels(&all), vec![".gitignore", "src/a.rs", "src/c.txt", "src/sub/b.rs"]);

        let rs = FileMask::new(&["*.rs".into()], &[]).unwrap();
        let only_rs = scope_files(dir.path(), &SearchScope::Project, &rs, None, &cancel).unwrap();
        assert_eq!(rels(&only_rs), vec!["src/a.rs", "src/sub/b.rs"]);

        let not_sub: PathFilter<'_> = &|rel, _| !rel.starts_with("src/sub/");
        let filtered = scope_files(dir.path(), &SearchScope::Project, &none, Some(not_sub), &cancel).unwrap();
        assert_eq!(rels(&filtered), vec![".gitignore", "src/a.rs", "src/c.txt"]);
    }

    #[test]
    fn directory_and_file_scopes() {
        let dir = tree();
        let none = FileMask::new(&[], &[]).unwrap();
        let cancel = CancellationToken::new();
        let sub = SearchScope::Directory { path: ide_core::IpcPath(dir.path().join("src/sub")) };
        assert_eq!(rels(&scope_files(dir.path(), &sub, &none, None, &cancel).unwrap()), vec!["src/sub/b.rs"]);
        let files = SearchScope::Files {
            paths: vec![
                ide_core::IpcPath(dir.path().join("src/a.rs")),
                ide_core::IpcPath(dir.path().join("src/new.rs")),
                ide_core::IpcPath(dir.path().join("src/a.rs")),
            ],
        };
        assert_eq!(
            rels(&scope_files(dir.path(), &files, &none, None, &cancel).unwrap()),
            vec!["src/a.rs", "src/new.rs"]
        );
    }

    #[test]
    fn pattern_scope() {
        let dir = tree();
        let none = FileMask::new(&[], &[]).unwrap();
        let cancel = CancellationToken::new();
        let scope = SearchScope::Pattern { pattern: "file:src//*.rs&&!file:src/sub//*".into() };
        assert_eq!(rels(&scope_files(dir.path(), &scope, &none, None, &cancel).unwrap()), vec!["src/a.rs"]);
        let bad = SearchScope::Pattern { pattern: "(".into() };
        assert!(scope_files(dir.path(), &bad, &none, None, &cancel).is_err());
    }
}
