//! What a checkout writes for many files at once: review compares hundreds of them, and a Git
//! process for each would take seconds.

use crate::{Repo, cli, repo::revision_entry};
use ide_core::{CancellationToken, IdeResult};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Checkout {
    /// There is no such file in the commit.
    Absent,
    /// The bytes a checkout writes, converted by Git itself.
    Bytes(Vec<u8>),
    /// Not to be told without running an external filter, or not to be read.
    Unknown,
}

/// What holds of the checked-out files at one moment, by their paths in the repository. Taken
/// before an agent writes: asked later, it would describe what the agent left.
#[derive(Default)]
pub struct CheckoutRecord {
    /// The size each file had on disk as the index last saw it. A file the index cannot vouch
    /// for (conflicted, hidden from status, or written too close to the index itself) is absent.
    pub sizes: HashMap<String, u64>,
    /// Files behind an external filter.
    pub filtered: HashSet<String>,
}

impl Repo {
    pub fn checkout_record(&self) -> IdeResult<CheckoutRecord> {
        use gix::index::entry::{Flags, Mode, Stage};
        let _scope = self.execution_scope();
        let index = self.gix()?.index_or_empty().map_err(crate::repo::gx)?;
        let written = index.timestamp();
        // By the second alone every file of a fresh checkout would count as written with it.
        let precision = gix::index::entry::stat::Options { use_nsec: true, ..Default::default() };
        let mut record = CheckoutRecord::default();
        let mut tracked = Vec::new();
        for entry in index.entries() {
            let Ok(rel) = std::str::from_utf8(entry.path(&index)) else { continue };
            tracked.push(rel);
            let hidden = Flags::SKIP_WORKTREE | Flags::ASSUME_VALID | Flags::INTENT_TO_ADD;
            if matches!(entry.mode, Mode::FILE | Mode::FILE_EXECUTABLE)
                && entry.stage() == Stage::Unconflicted
                && !entry.flags.intersects(hidden)
                && !entry.stat.is_racy(written, precision)
            {
                record.sizes.insert(rel.to_owned(), u64::from(entry.stat.size));
            }
        }
        let (_, external) = self.checkout_config()?;
        if !external.is_empty() {
            let attributes = self.checkout_attributes(&tracked)?;
            record.filtered = attributes
                .into_iter()
                .filter(|((_, name), value)| name == "filter" && external.contains(value))
                .map(|((rel, _), _)| rel)
                .collect();
        }
        Ok(record)
    }

    /// Each of `paths` at `rev` as a checkout would write it, in the same order. External filters
    /// (`filter.<name>.smudge` or `.process`, Git LFS among them) are not run, and a blob a
    /// partial clone lacks is not fetched.
    pub fn files_checked_out(&self, paths: &[PathBuf], rev: &str) -> IdeResult<Vec<Checkout>> {
        let _scope = self.execution_scope();
        let gix = self.gix()?;
        let mut out = vec![Checkout::Absent; paths.len()];
        // Position, object, path and blob of each file the commit has.
        let mut found = Vec::new();
        for (i, path) in paths.iter().enumerate() {
            let read = || -> IdeResult<_> {
                let given = self.given_rel_path(path)?;
                let rel = self.rel_path(path)?;
                let Some((mode, id)) = revision_entry(&gix, &given, &rel, rev)? else { return Ok(None) };
                if !mode.is_blob_or_symlink() {
                    return Ok(None);
                }
                let blob = gix.find_object(id).map_err(crate::repo::gx)?.detach().data;
                Ok(Some((id, rel, blob)))
            };
            match read() {
                Ok(Some((_, rel, _))) if rel.contains('\n') => out[i] = Checkout::Unknown,
                Ok(Some((id, rel, blob))) => found.push((i, id, rel, blob)),
                Ok(None) => {}
                Err(_) => out[i] = Checkout::Unknown,
            }
        }
        if found.is_empty() {
            return Ok(out);
        }
        let (autocrlf, external) = self.checkout_config()?;
        let rels: Vec<_> = found.iter().map(|(_, _, rel, _)| rel.as_str()).collect();
        let attributes = self.checkout_attributes(&rels)?;
        let mut converted = Vec::new();
        for (i, id, rel, blob) in found {
            let of = |name: &str| attributes.get(&(rel.clone(), name.to_owned())).map_or("unspecified", String::as_str);
            let unset = |name: &str| matches!(of(name), "unspecified" | "unset");
            let plain_lines = of("text") == "unset"
                || !autocrlf && ["text", "crlf", "eol"].iter().all(|name| of(name) == "unspecified");
            if external.contains(of("filter")) {
                out[i] = Checkout::Unknown;
            } else if plain_lines && unset("ident") && unset("working-tree-encoding") {
                out[i] = Checkout::Bytes(blob);
            } else {
                converted.push((i, id, rel));
            }
        }
        if !converted.is_empty() {
            self.convert(&converted, &mut out)?;
        }
        Ok(out)
    }

    /// `core.autocrlf` as it applies to a checkout, and the filters that run a command then.
    fn checkout_config(&self) -> IdeResult<(bool, BTreeSet<String>)> {
        let pattern = r"^(filter\..*\.(smudge|process)|core\.autocrlf)$";
        let out = cli::run_raw(self.root(), &["config", "-z", "--get-regexp", pattern], None)?;
        // Exit code 1 says nothing matched.
        if !matches!(out.code, Some(0 | 1)) {
            return Err(ide_core::IdeError::internal("cannot read the Git config"));
        }
        let mut values = BTreeMap::new();
        for item in out.stdout_str().split('\0').filter(|item| !item.is_empty()) {
            // A key without a value is Git's implicit true.
            let (key, value) = item.split_once('\n').unwrap_or((item, "true"));
            values.insert(key.to_owned(), value.to_owned());
        }
        let autocrlf = values
            .get("core.autocrlf")
            .is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "true" | "yes" | "on" | "1"));
        let external = values
            .iter()
            .filter(|(_, command)| !command.is_empty())
            .filter_map(|(key, _)| Some(key.strip_prefix("filter.")?.rsplit_once('.')?.0.to_owned()))
            .collect();
        Ok((autocrlf, external))
    }

    /// The attributes that change what a checkout writes, by path and name.
    fn checkout_attributes(&self, rels: &[&str]) -> IdeResult<BTreeMap<(String, String), String>> {
        let input: String = rels.iter().map(|rel| format!("{rel}\0")).collect();
        let args = ["check-attr", "--stdin", "-z", "filter", "text", "crlf", "eol", "ident", "working-tree-encoding"];
        let out = cli::run(self.root(), &args, Some(input.as_bytes()))?.stdout_str();
        let mut fields = out.split('\0');
        let mut attributes = BTreeMap::new();
        while let (Some(rel), Some(name), Some(value)) = (fields.next(), fields.next(), fields.next()) {
            attributes.insert((rel.to_owned(), name.to_owned()), value.to_owned());
        }
        Ok(attributes)
    }

    fn convert(&self, files: &[(usize, gix::ObjectId, String)], out: &mut [Checkout]) -> IdeResult<()> {
        // The size in an answer's header is the blob's, not the converted text's: each answer
        // is ended by asking for an object that is not there, under a name no file can hold.
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
        let end = format!("openidea-end-{}-{nanos}", std::process::id());
        let input: String = files.iter().map(|(_, id, rel)| format!("{id} {rel}\n{end} x\n")).collect();
        let args = ["cat-file", "--batch", "--filters"];
        let Ok(answers) = cli::run(self.root(), &args, Some(input.as_bytes())) else {
            // One file Git cannot convert ends the batch: ask for them one by one.
            for (i, id, rel) in files {
                let path = format!("--path={rel}");
                let one = cli::run(self.root(), &["cat-file", "--filters", &path, &id.to_string()], None);
                out[*i] = one.map_or(Checkout::Unknown, |o| Checkout::Bytes(o.stdout));
            }
            return Ok(());
        };
        let marker = format!("\n{end} missing\n").into_bytes();
        let mut rest = answers.stdout.as_slice();
        for (i, ..) in files {
            let start = rest.iter().position(|b| *b == b'\n').map(|at| at + 1);
            let found = start.and_then(|start| {
                let body = &rest[start..];
                body.windows(marker.len()).position(|w| w == marker).map(|len| (start, len))
            });
            let Some((start, len)) = found else {
                out[*i] = Checkout::Unknown;
                continue;
            };
            out[*i] = Checkout::Bytes(rest[start..start + len].to_vec());
            rest = &rest[start + len + marker.len()..];
        }
        Ok(())
    }

    /// Those of `paths` whose index entry and file on disk both hold what `rev` has, as far as
    /// the index knows without reading the files.
    pub fn unchanged_since(&self, paths: &[PathBuf], rev: &str) -> IdeResult<BTreeSet<PathBuf>> {
        let _scope = self.execution_scope();
        let mut rels = BTreeMap::new();
        for path in paths {
            rels.insert(self.rel_path(path)?, path.clone());
        }
        let base = ["diff-index", "--name-only", "-z", rev, "--"];
        let specs: Vec<_> = rels.keys().map(|rel| format!(":(literal){rel}")).collect();
        let mut changed = BTreeSet::new();
        for batch in cli::batch_paths(cli::base_command_line_len(&base), &specs, cli::command_line_limit()) {
            let mut args = base.to_vec();
            args.extend(batch.iter().map(String::as_str));
            let out = cli::run_cancellable(self.root(), &args, &CancellationToken::new())?;
            changed.extend(out.stdout_str().split('\0').map(Path::new).map(Path::to_owned));
        }
        Ok(rels.into_iter().filter(|(rel, _)| !changed.contains(Path::new(rel))).map(|(_, path)| path).collect())
    }

    /// [`Repo::review_ignored`] for many paths, with one Git process.
    pub fn review_ignored_among(&self, paths: &[PathBuf]) -> IdeResult<BTreeSet<PathBuf>> {
        let _scope = self.execution_scope();
        let mut rels = BTreeMap::new();
        for path in paths {
            rels.insert(format!("./{}", self.rel_path(path)?), path.clone());
        }
        let input: String = rels.keys().map(|rel| format!("{rel}\0")).collect();
        let out = cli::run_raw(self.root(), &["check-ignore", "--no-index", "-z", "--stdin"], Some(input.as_bytes()))?;
        if !matches!(out.code, Some(0 | 1)) {
            return Err(ide_core::IdeError::internal("cannot read the ignore rules"));
        }
        let mut ignored: BTreeSet<_> = out.stdout_str().split('\0').filter_map(|rel| rels.get(rel).cloned()).collect();
        let names = self.ignored.read().unwrap_or_else(|p| p.into_inner());
        ignored.extend(rels.iter().filter(|(rel, _)| names.is_ignored_path(&rel[2..])).map(|(_, path)| path.clone()));
        Ok(ignored)
    }
}
