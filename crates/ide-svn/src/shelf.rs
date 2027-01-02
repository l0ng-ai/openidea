//! Shelve Changes for a working copy: the shelf keeps a patch in Git form (as for a Git
//! repository); `svn diff --git` writes it, `svn patch` applies it back.

use crate::backend::outermost;
use crate::cli::args;
use crate::workspace::WorkingCopy;
use ide_core::{IdeError, IdeResult};
use ide_vcs::{ApplyOutcome, ChangeKind};
use std::io::Write;
use std::path::{Path, PathBuf};

const MERGE_INFO: &str = "svn:mergeinfo";

impl WorkingCopy {
    /// The patch Shelve Changes saves for `paths`: text, binary files (Git binary patches) and
    /// property changes, named relative to the root. Copies and moves are in it as additions
    /// (and the deletion of a move's source): their history is not kept. Refused when a change
    /// of `paths` would be missing from it (an unversioned file, a conflict, a binary file this
    /// svn does not write into a patch, an empty folder), so that reverting them loses nothing.
    /// The properties of a new folder go with its files, which stand for it in the Changes view.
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
        let targets = outermost(targets);
        let mut argv = args(["diff", "--git", "--show-copies-as-adds", "--internal-diff"]);
        argv.extend(targets.iter().map(|p| self.diff_target(p, false)));
        let raw = String::from_utf8(self.run(&argv)?)
            .map_err(|_| IdeError::invalid("only UTF-8 text files can be shelved in a Subversion working copy"))?;
        let repository = self.current_repository().path;
        let (mut patch, files) =
            rooted(&raw, repository.trim_matches('/'), &|path| self.merge_info_hunk(&self.abs(path)))?;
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
        // After their files: `svn patch` adds a folder with the first file in it.
        for folder in self.new_folders_above(&targets)? {
            patch.push_str(&new_folder_properties(&self.rel(&folder), &self.properties(&folder)?));
        }
        Ok(patch)
    }

    /// The folders above `paths` that are new here, neither copied nor moved.
    fn new_folders_above(&self, paths: &[PathBuf]) -> IdeResult<Vec<PathBuf>> {
        let mut above: Vec<PathBuf> = paths
            .iter()
            .flat_map(|p| p.ancestors().skip(1).take_while(|d| d.starts_with(self.root()) && *d != self.root()))
            .map(Path::to_path_buf)
            .collect();
        above.sort();
        above.dedup();
        if above.is_empty() {
            return Ok(above);
        }
        let entries = self.entries_at(&above, &["--depth", "empty"])?;
        Ok(entries.into_iter().filter(|e| e.item == "added" && !e.copied).map(|e| PathBuf::from(e.path)).collect())
    }

    /// The change of `svn:mergeinfo` on `path` as the hunk any other property has.
    fn merge_info_hunk(&self, path: &Path) -> IdeResult<String> {
        let change = self.properties_diff(path)?.into_iter().find(|p| p.name == MERGE_INFO);
        let (old, new) = change.map(|p| (p.base_value, p.value)).unwrap_or_default();
        Ok(property_hunk(old.as_deref().unwrap_or_default(), new.as_deref().unwrap_or_default()))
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
/// Merge information, which svn describes (`Merged /branches/x:r3-5`) in a way `svn patch` skips
/// without a word, is written as the hunk `merge_info` gives for a file.
fn rooted(
    raw: &str,
    repository: &str,
    merge_info: &dyn Fn(&str) -> IdeResult<String>,
) -> IdeResult<(String, Vec<String>)> {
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
    // The property whose change is being read, and whether svn described it.
    let mut property = "";
    let mut described = false;
    for line in raw.split_inclusive('\n') {
        let bare = line.trim_end_matches(['\n', '\r']);
        let end = &line[bare.len()..];
        if std::mem::take(&mut described) && (bare.starts_with("   Merged ") || bare.starts_with("   Reverse-merged "))
        {
            described = true;
            continue;
        }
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
            property = "";
            let path = local(path).unwrap_or_else(|_| path.to_owned());
            out.push_str(&format!("Property changes on: {path}{end}"));
            continue;
        }
        if let Some(name) = ["Added: ", "Modified: ", "Deleted: "].iter().find_map(|verb| bare.strip_prefix(verb)) {
            property = name;
        }
        // `## -0,0 +0,1 ##`: lines, but at no place on either side. Not a hunk, but svn's description.
        if property == MERGE_INFO && bare.starts_with("## -0,") && bare.contains(" +0,") {
            out.push_str(&merge_info(files.last().map_or(".", String::as_str))?);
            described = true;
            continue;
        }
        if bare.starts_with("@@ ") || bare.starts_with("GIT binary patch") {
            header = false;
        }
        out.push_str(line);
    }
    Ok((out, files))
}

/// The properties of a new folder as `svn diff --git` writes them (which cannot leave out the
/// files in the folder); nothing for a folder without any.
fn new_folder_properties(rel: &str, properties: &[(String, String)]) -> String {
    if properties.is_empty() {
        return String::new();
    }
    let mut out = format!(
        "diff --git a/{rel} b/{rel}\n--- a/{rel}\t(nonexistent)\n+++ b/{rel}\t(working copy)\n\n\
         Property changes on: {rel}\n{}\n",
        "_".repeat(67)
    );
    for (name, value) in properties {
        out.push_str(&format!("Added: {name}\n{}", property_hunk("", value)));
    }
    out
}

/// A property's change from `old` to `new` (empty: not set) as one hunk of `svn diff`.
fn property_hunk(old: &str, new: &str) -> String {
    let side = |value: &str| match value.lines().count() {
        0 => "0,0".to_owned(),
        n => format!("1,{n}"),
    };
    let mut out = format!("## -{} +{} ##\n", side(old), side(new));
    for (sign, value) in [('-', old), ('+', new)] {
        for line in value.lines() {
            out.push_str(&format!("{sign}{line}\n"));
        }
        if !value.is_empty() && !value.ends_with('\n') {
            out.push_str("\\ No newline at end of property\n");
        }
    }
    out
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
    use super::{patched, property_hunk, rooted};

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
        let none = |_: &str| -> ide_core::IdeResult<String> { unreachable!("no merge information") };
        let (patch, files) = rooted(raw, "trunk", &none).unwrap();
        assert_eq!(files, ["a.txt", "."]);
        assert_eq!(
            patch,
            "diff --git a/a.txt b/a.txt\n--- a/a.txt\t(revision 2)\n+++ b/a.txt\t(working copy)\n@@ -1 +1,2 @@\n \
             hello\n+--- a/trunk/x\ndiff --git a/. b/.\n--- a/.\t(revision 2)\n+++ b/.\t(working copy)\n\n\
             Property changes on: .\n___________________________________________________________________\n\
             Added: p\n## -0,0 +1 ##\n+v\n"
        );
        assert!(rooted("Index: b.bin\n=====\nCannot display: file marked as a binary type.\n", "", &none).is_err());
        assert!(rooted("diff --git a/other/a b/other/a\n", "trunk", &none).is_err());
    }

    #[test]
    fn writes_merge_information_as_a_hunk() {
        let raw = "diff --git a/trunk b/trunk\n\
            --- a/trunk\t(revision 2)\n\
            +++ b/trunk\t(working copy)\n\
            \n\
            Property changes on: trunk\n\
            ___________________________________________________________________\n\
            Modified: svn:mergeinfo\n\
            ## -0,0 +0,2 ##\n\
            \x20  Reverse-merged /branches/x:r3\n\
            \x20  Merged /branches/y:r7\n\
            Added: p\n\
            ## -0,0 +1,2 ##\n\
            +v\n\
            +## -0,0 +0,1 ##\n";
        let hunk = |path: &str| Ok(property_hunk(&format!("/branches/x:3 of {path}"), "/branches/y:7\n/branches/z:8"));
        let (patch, _) = rooted(raw, "trunk", &hunk).unwrap();
        assert!(
            patch.ends_with(
                "Modified: svn:mergeinfo\n## -1,1 +1,2 ##\n-/branches/x:3 of .\n\\ No newline at end of property\n\
                 +/branches/y:7\n+/branches/z:8\n\\ No newline at end of property\n\
                 Added: p\n## -0,0 +1,2 ##\n+v\n+## -0,0 +0,1 ##\n"
            ),
            "{patch}"
        );
        assert_eq!(property_hunk("a\n", ""), "## -1,1 +0,0 ##\n-a\n");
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
