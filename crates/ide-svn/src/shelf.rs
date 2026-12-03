//! Shelve Changes for a working copy: the shelf keeps a patch in Git form (as for a Git
//! repository); `svn diff --git` writes it, `svn patch` applies it back.

use crate::backend::outermost;
use crate::cli::args;
use crate::workspace::WorkingCopy;
use ide_core::{IdeError, IdeResult};
use ide_vcs::{ApplyOutcome, ChangeKind};
use std::io::Write;
use std::path::PathBuf;

impl WorkingCopy {
    /// The patch Shelve Changes saves for `paths`: text, binary files (Git binary patches) and
    /// property changes, named relative to the root. Copies and moves are in it as additions
    /// (and the deletion of a move's source): their history is not kept. Refused when a change
    /// of `paths` would be missing from it (an unversioned file, a conflict, a binary file this
    /// svn does not write into a patch, an empty folder), so that reverting them loses nothing.
    pub fn shelf_patch(&self, paths: &[PathBuf]) -> IdeResult<String> {
        let inside = self.inside(paths);
        if inside.len() != paths.len() {
            return Err(IdeError::invalid("select files of one Subversion working copy to shelve"));
        }
        let status = self.status_of(&inside)?;
        for file in &status {
            match file.unstaged {
                Some(ChangeKind::Untracked) => {
                    return Err(IdeError::invalid(format!(
                        "{} is not under version control: add it to Subversion before shelving it",
                        file.rel_path
                    )));
                }
                Some(ChangeKind::Conflicted) => {
                    return Err(IdeError::invalid(format!(
                        "resolve the conflict in {} before shelving it",
                        file.rel_path
                    )));
                }
                _ => {}
            }
        }
        // The source of a move goes with its destination: its deletion is part of the change.
        let mut targets = inside;
        targets.extend(status.iter().filter_map(|f| f.renamed_from.as_deref().map(|from| self.abs(from))));
        let mut argv = args(["diff", "--git", "--show-copies-as-adds", "--internal-diff"]);
        argv.extend(outermost(targets).iter().map(|p| self.diff_target(p, false)));
        let raw = String::from_utf8(self.run(&argv)?)
            .map_err(|_| IdeError::invalid("only UTF-8 text files can be shelved in a Subversion working copy"))?;
        let repository = self.current_repository().path;
        let (patch, files) = rooted(&raw, repository.trim_matches('/'))?;
        for file in &status {
            let rel = if file.rel_path.is_empty() { "." } else { file.rel_path.as_str() };
            let below = format!("{rel}/");
            if !files.iter().any(|f| f == rel || f.starts_with(&below)) {
                return Err(IdeError::invalid(format!("the change of {rel} cannot be shelved")));
            }
        }
        if files.is_empty() {
            return Err(IdeError::invalid("no changes to shelve"));
        }
        Ok(patch)
    }

    /// Reverts `paths` once their changes are on the shelf as `patch` (as Rollback does: added
    /// files are removed). Refused, and nothing reverted, when they no longer match `patch`.
    pub fn shelf_revert(&self, paths: &[PathBuf], patch: &str) -> IdeResult<()> {
        self.exclusively(|| {
            if self.shelf_patch(paths)? != patch {
                return Err(IdeError::invalid("Files changed while shelving. The captured changes are on the Shelf."));
            }
            self.revert(paths)
        })
    }

    /// Unshelve: `svn patch` of a patch [`shelf_patch`](Self::shelf_patch) made. Files svn
    /// could not patch (a rejected hunk, left in `<file>.svnpatch.rej`; a skipped file) are
    /// conflicts.
    pub fn unshelve(&self, patch: &str) -> IdeResult<ApplyOutcome> {
        let mut file = tempfile::NamedTempFile::new()?;
        file.write_all(patch.as_bytes())?;
        file.flush()?;
        let argv = [args(["patch"]), vec![file.path().as_os_str().to_owned()]].concat();
        let out = self.exclusively(|| self.run(&argv))?;
        Ok(patched(&String::from_utf8_lossy(&out)))
    }
}

/// `svn diff --git` output with the files named relative to the working copy's root (svn names
/// them by their path in the repository, `repository` being the root's), and its `Index:`
/// banners left out. The root's own change (a property) is `.`. Also the files, in order.
fn rooted(raw: &str, repository: &str) -> IdeResult<(String, Vec<String>)> {
    let local = |path: &str| -> IdeResult<String> {
        if repository.is_empty() {
            return Ok(path.to_owned());
        }
        if path == repository {
            return Ok(".".to_owned());
        }
        path.strip_prefix(repository)
            .and_then(|rest| rest.strip_prefix('/'))
            .map(str::to_owned)
            .ok_or_else(|| IdeError::invalid(format!("svn diff named {path}, outside the working copy")))
    };
    let mut out = String::with_capacity(raw.len());
    let mut files = Vec::new();
    // The file of the last `Index:` banner, and whether its header (before any hunk) is being read.
    let mut index = String::new();
    let mut header = false;
    let mut banner = false;
    for line in raw.split_inclusive('\n') {
        let bare = line.trim_end_matches(['\n', '\r']);
        let end = &line[bare.len()..];
        if let Some(name) = bare.strip_prefix("Index: ") {
            index = name.to_owned();
            banner = true;
            continue;
        }
        if std::mem::take(&mut banner) && !bare.is_empty() && bare.bytes().all(|b| b == b'=') {
            continue;
        }
        if bare.starts_with("Cannot display: ") {
            return Err(IdeError::invalid(format!(
                "{index} is a binary file, which this svn does not write into a patch: it cannot be shelved"
            )));
        }
        if let Some(rest) = bare.strip_prefix("diff --git a/") {
            // `a/<path> b/<path>`: the same path twice, as copies are additions here.
            let n = rest.len().saturating_sub(3) / 2;
            let path = rest.get(..n).filter(|p| rest.get(n..) == Some(&format!(" b/{p}")));
            let path = local(path.ok_or_else(|| IdeError::invalid(format!("unexpected svn diff header: {bare}")))?)?;
            out.push_str(&format!("diff --git a/{path} b/{path}{end}"));
            files.push(path);
            header = true;
            continue;
        }
        if header && let Some((marker, rest)) = bare.split_at_checked(4).filter(|(m, _)| *m == "--- " || *m == "+++ ") {
            let (path, label) = rest.split_once('\t').map_or((rest, ""), |(p, l)| (p, l));
            let side = &path[..path.len().min(2)];
            if let Some(path) = path.strip_prefix("a/").or_else(|| path.strip_prefix("b/")) {
                let tab = if label.is_empty() { "" } else { "\t" };
                out.push_str(&format!("{marker}{side}{}{tab}{label}{end}", local(path)?));
                continue;
            }
        }
        if let Some(path) = bare.strip_prefix("Property changes on: ") {
            header = false;
            let path = local(path).unwrap_or_else(|_| path.to_owned());
            out.push_str(&format!("Property changes on: {path}{end}"));
            continue;
        }
        if bare.starts_with("@@ ") || bare.starts_with("GIT binary patch") {
            header = false;
        }
        out.push_str(line);
    }
    Ok((out, files))
}

/// What `svn patch` printed, as applied and conflicted files. A line is `XY` status columns
/// and the path from the 11th character on (`U`pdated, `A`dded, `D`eleted, `G` merged with an
/// offset, `C` with a rejected hunk); `Skipped '<path>' -- …` is a file it left alone.
fn patched(out: &str) -> ApplyOutcome {
    let mut outcome = ApplyOutcome { applied: Vec::new(), conflicts: Vec::new() };
    let path = |p: &str| p.replace('\\', "/");
    for line in out.lines() {
        if let Some(rest) = line.strip_prefix("Skipped") {
            if let Some((_, rest)) = rest.split_once('\'')
                && let Some((skipped, _)) = rest.split_once('\'')
            {
                outcome.conflicts.push(path(skipped));
            }
            continue;
        }
        let Some((columns, name)) = line.split_at_checked(10) else { continue };
        if name.is_empty() || !columns.bytes().all(|b| b" UADGCR".contains(&b)) || columns.trim().is_empty() {
            continue;
        }
        let name = path(name);
        if columns.contains('C') {
            outcome.conflicts.push(name);
        } else {
            outcome.applied.push(name);
        }
    }
    outcome.applied.retain(|p| !outcome.conflicts.contains(p));
    outcome.applied.dedup();
    outcome.conflicts.dedup();
    outcome
}

#[cfg(test)]
mod tests {
    use super::{patched, rooted};

    #[test]
    fn names_files_from_the_working_copy_root() {
        let raw = "Index: a.txt\n\
            ===================================================================\n\
            diff --git a/trunk/a.txt b/trunk/a.txt\n\
            --- a/trunk/a.txt\t(revision 2)\n\
            +++ b/trunk/a.txt\t(working copy)\n\
            @@ -1 +1,2 @@\n\
            \x20hello\n\
            +--- a/trunk/x\n\
            Index: .\n\
            ===================================================================\n\
            diff --git a/trunk b/trunk\n\
            --- a/trunk\t(revision 2)\n\
            +++ b/trunk\t(working copy)\n\
            \n\
            Property changes on: trunk\n\
            ___________________________________________________________________\n\
            Added: p\n\
            ## -0,0 +1 ##\n\
            +v\n";
        let (patch, files) = rooted(raw, "trunk").unwrap();
        assert_eq!(files, ["a.txt", "."]);
        assert_eq!(
            patch,
            "diff --git a/a.txt b/a.txt\n--- a/a.txt\t(revision 2)\n+++ b/a.txt\t(working copy)\n@@ -1 +1,2 @@\n \
             hello\n+--- a/trunk/x\ndiff --git a/. b/.\n--- a/.\t(revision 2)\n+++ b/.\t(working copy)\n\n\
             Property changes on: .\n___________________________________________________________________\n\
             Added: p\n## -0,0 +1 ##\n+v\n"
        );
        assert!(rooted("Index: b.bin\n=====\nCannot display: file marked as a binary type.\n", "").is_err());
        assert!(rooted("diff --git a/other/a b/other/a\n", "trunk").is_err());
    }

    #[test]
    fn reads_what_svn_patch_did() {
        let out = "U         a.txt\nC         b.txt\n>         rejected hunk @@ -1,1 +1,2 @@\n\
                   Skipped 'n.txt' -- obstructed by unversioned node\n U        .\nA         sub\\new.txt\n\
                   Summary of conflicts:\n  Text conflicts: 1\n";
        let outcome = patched(out);
        assert_eq!(outcome.applied, ["a.txt", ".", "sub/new.txt"]);
        assert_eq!(outcome.conflicts, ["b.txt", "n.txt"]);
    }
}
