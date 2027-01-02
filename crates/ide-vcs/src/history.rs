//! Commit history (topological walk) and per-commit changed files via gitoxide.

use crate::repo::{gx, link_target, resolve, to_string};
use crate::{ChangeKind, ChangedFile, Commit, LogDetails, LogOrder, LogQuery, Repo, RevisionChange};
use gix::ObjectId;
use gix::bstr::ByteSlice;
use ide_core::{CancellationToken, IdeError, IdeResult};
use redb::ReadableDatabase;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant};

pub(crate) struct LogSignature {
    pub code: String,
    pub signer: String,
    pub key: String,
    pub fingerprint: String,
}

impl LogSignature {
    pub(crate) fn apply(&self, details: &mut LogDetails) {
        details.signature.clone_from(&self.code);
        details.signer.clone_from(&self.signer);
        details.key.clone_from(&self.key);
        details.fingerprint.clone_from(&self.fingerprint);
    }
}

const SIGNATURE_TTL: Duration = Duration::from_secs(60);
const MAX_SIGNATURES: usize = 1_000;

#[derive(Default)]
pub(crate) struct LogSignatureCache {
    pub generation: u64,
    entries: HashMap<ObjectId, (Instant, LogSignature)>,
}

impl LogSignatureCache {
    pub(crate) fn clear(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.entries.clear();
    }

    pub(crate) fn get(&self, id: &ObjectId, now: Instant) -> Option<&LogSignature> {
        self.entries
            .get(id)
            .filter(|(checked_at, _)| now.saturating_duration_since(*checked_at) < SIGNATURE_TTL)
            .map(|(_, signature)| signature)
    }

    pub(crate) fn store(&mut self, generation: u64, checked_at: Instant, signatures: HashMap<ObjectId, LogSignature>) {
        if generation != self.generation || signatures.is_empty() {
            return;
        }
        self.entries.retain(|_, (time, _)| checked_at.saturating_duration_since(*time) < SIGNATURE_TTL);
        for (id, signature) in signatures {
            if self.entries.get(&id).is_none_or(|(time, _)| *time <= checked_at) {
                self.entries.insert(id, (checked_at, signature));
            }
        }
        let excess = self.entries.len().saturating_sub(MAX_SIGNATURES);
        if excess > 0 {
            let mut ages: Vec<_> = self.entries.iter().map(|(id, (time, _))| (*time, *id)).collect();
            ages.sort_unstable();
            for (_, id) in ages.into_iter().take(excess) {
                self.entries.remove(&id);
            }
        }
    }
}

pub(crate) fn log_signatures(
    root: &Path,
    commits: &HashSet<ObjectId>,
    cancel: &CancellationToken,
) -> IdeResult<HashMap<ObjectId, LogSignature>> {
    if commits.is_empty() {
        return Ok(HashMap::new());
    }
    let mut stdin = String::new();
    for id in commits {
        use std::fmt::Write;
        let _ = writeln!(stdin, "{id}");
    }
    let output = crate::cli::run_cancellable_stdin(
        root,
        &[
            "log",
            "--no-walk=unsorted",
            "--no-show-signature",
            "--no-notes",
            "--no-decorate",
            "-z",
            "--format=%H%x00%G?%x00%GS%x00%GK%x00%GF",
            "--stdin",
            "--",
        ],
        stdin.as_bytes(),
        cancel,
    )?;
    let text = output.stdout_str();
    let fields: Vec<_> = text.split_terminator('\0').collect();
    Ok(fields
        .as_chunks::<5>()
        .0
        .iter()
        .filter_map(|row| {
            let id = ObjectId::from_hex(row[0].as_bytes()).ok()?;
            let code = match row[1] {
                "G" | "U" | "B" | "E" | "X" | "Y" | "R" => row[1],
                // The caller only requests commits with a signature header.
                _ => "E",
            };
            Some((
                id,
                LogSignature {
                    code: code.into(),
                    signer: row[2].into(),
                    key: row[3].into(),
                    fingerprint: row[4].into(),
                },
            ))
        })
        .collect())
}

/// Source-side commits that have no equivalent on the target branch.
pub(crate) fn not_cherry_picked(
    r: &Repo,
    source: &str,
    target: &str,
    cancel: &CancellationToken,
) -> IdeResult<Option<Vec<String>>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let repo = r.gix()?;
    let Some(source) = comparison_tip(&repo, source)? else { return Ok(None) };
    let Some(target) = comparison_tip(&repo, target)? else { return Ok(None) };
    if source == target {
        return Ok(Some(Vec::new()));
    }
    let out = crate::cli::run_cancellable(r.root(), &["cherry", "--no-abbrev", &target, &source], cancel)?;
    let mut unmatched =
        out.stdout_str().lines().filter_map(|line| line.strip_prefix("+ ").map(str::to_owned)).collect::<HashSet<_>>();
    if unmatched.is_empty() {
        return Ok(Some(Vec::new()));
    }

    // A pick resolved with conflicts can have a different patch-id. Match the recorded
    // origin or the original author, author time and message on the other side.
    let range = format!("{target}...{source}");
    let history = crate::cli::run_cancellable(
        r.root(),
        &[
            "log",
            "--left-right",
            "--no-merges",
            "--no-notes",
            "--no-show-signature",
            "-z",
            "--format=%m%H%x00%an%x00%ae%x00%at%x00%B",
            &range,
            "--",
        ],
        cancel,
    )?;
    let fields: Vec<_> = history.stdout.split(|byte| *byte == 0).collect();
    let records = fields.as_chunks::<5>().0.iter();
    let mut target_metadata = HashSet::new();
    for row in records.clone().filter(|row| row[0].starts_with(b"<")) {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        target_metadata.insert(&row[1..]);
        if let Some(origin) = String::from_utf8_lossy(row[4])
            .trim_end()
            .lines()
            .last()
            .and_then(|line| line.strip_prefix("(cherry picked from commit "))
            .and_then(|line| line.strip_suffix(')'))
        {
            unmatched.remove(origin);
        }
    }
    for row in records.filter(|row| row[0].starts_with(b">")) {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if target_metadata.contains(&row[1..]) {
            unmatched.remove(String::from_utf8_lossy(&row[0][1..]).as_ref());
        }
    }
    let mut commits: Vec<_> = unmatched.into_iter().collect();
    commits.sort_unstable();
    Ok(Some(commits))
}

fn comparison_tip(repo: &gix::Repository, rev: &str) -> IdeResult<Option<String>> {
    if rev != "HEAD" && !rev.starts_with("refs/") {
        for namespace in ["heads", "remotes"] {
            let name = format!("refs/{namespace}/{rev}");
            if let Some(mut reference) = repo.try_find_reference(name.as_str()).map_err(gx)? {
                return reference.peel_to_id().map(|id| Some(id.to_string())).map_err(gx);
            }
        }
    }
    Ok(resolve(repo, rev).ok().map(|id| id.to_string()))
}

/// Log "Text or hash" filter: the message (substring or regex), or a hash prefix.
enum TextFilter {
    /// Commits `git log --grep` selected, or whose id starts with `hash`.
    Selected {
        ids: HashSet<ObjectId>,
        hash: Option<String>,
    },
    /// Case-insensitive non-ASCII text: git folds case only for ASCII under the C locale.
    Folded(String),
    Regex(regex_lite::Regex),
}

impl TextFilter {
    fn new(
        r: &Repo,
        scopes: &[String],
        q: &LogQuery,
        text: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<Self>> {
        let text = text.trim();
        if text.is_empty() {
            return Ok(None);
        }
        if q.text_regex {
            let re = regex_lite::RegexBuilder::new(text)
                .case_insensitive(!q.text_match_case)
                .multi_line(true)
                .build()
                .map_err(|e| IdeError::invalid(format!("invalid regular expression: {e}")))?;
            return Ok(Some(Self::Regex(re)));
        }
        if !q.text_match_case && !text.is_ascii() {
            return Ok(Some(Self::Folded(text.to_lowercase())));
        }
        let mut filter = vec!["--fixed-strings".to_string(), format!("--grep={text}")];
        if !q.text_match_case {
            filter.push("--regexp-ignore-case".into());
        }
        let ids = git_select(r, scopes, &filter, &[], q.first_parent, cancel)?;
        let hash = (text.len() >= 4 && text.bytes().all(|b| b.is_ascii_hexdigit())).then(|| text.to_ascii_lowercase());
        Ok(Some(Self::Selected { ids, hash }))
    }

    fn matches(&self, repo: &gix::Repository, index: &mut crate::log_index::LogIndex, id: ObjectId) -> IdeResult<bool> {
        Ok(match self {
            Self::Regex(re) => re.is_match(&index.message(repo, id)?),
            Self::Folded(needle) => index.message(repo, id)?.to_lowercase().contains(needle.as_str()),
            Self::Selected { ids, hash } => {
                ids.contains(&id) || hash.as_ref().is_some_and(|h| id.to_string().starts_with(h.as_str()))
            }
        })
    }
}

/// Commits git selects from each scope with `filter`. Path limiting uses git's history
/// simplification and, when the repository has them, changed-path Bloom filters.
fn git_select(
    r: &Repo,
    scopes: &[String],
    filter: &[String],
    paths: &[String],
    first_parent: bool,
    cancel: &CancellationToken,
) -> IdeResult<HashSet<ObjectId>> {
    let mut ids = HashSet::new();
    for scope in scopes {
        let mut args =
            vec!["log".to_string(), "--format=%H".into(), "--no-show-signature".into(), "--no-follow".into()];
        if first_parent {
            args.push("--first-parent".into());
        }
        args.extend(filter.iter().cloned());
        let revs: Vec<String> = scope.split_whitespace().map(str::to_string).collect();
        let stdin = revision_args(&mut args, &revs, &[], Some(paths));
        let output = run_log(r, args, stdin.as_deref(), cancel)?;
        for line in output.stdout_str().lines() {
            ids.insert(ObjectId::from_hex(line.as_bytes()).map_err(gx)?);
        }
    }
    Ok(ids)
}

/// Keep revision walks below a conservative argv budget on every platform. Exclusions
/// always use stdin; large walks move revisions and literal pathspecs there together.
fn revision_args(
    args: &mut Vec<String>,
    revs: &[String],
    excluded: &[String],
    paths: Option<&[String]>,
) -> Option<String> {
    let long = revs.iter().chain(excluded).map(|rev| rev.len() + 12).sum::<usize>()
        + paths.into_iter().flatten().map(|path| path.len() + 12).sum::<usize>()
        > 8 * 1024;
    let stdin = if long {
        let mut text = revs.iter().chain(excluded).map(|rev| format!("{rev}\n")).collect::<String>();
        if let Some(paths) = paths {
            text.push_str("--\n");
            for path in paths {
                text.push_str(&format!(":(literal){path}\n"));
            }
        }
        Some(text)
    } else {
        (!excluded.is_empty()).then(|| excluded.join("\n") + "\n")
    };
    if stdin.is_some() {
        args.push("--stdin".into());
    }
    args.push("--end-of-options".into());
    if !long {
        args.extend(revs.iter().cloned());
        if let Some(paths) = paths {
            args.push("--".into());
            args.extend(paths.iter().map(|path| format!(":(literal){path}")));
        }
    }
    stdin
}

fn run_log(
    r: &Repo,
    args: Vec<String>,
    stdin: Option<&str>,
    cancel: &CancellationToken,
) -> IdeResult<crate::cli::Output> {
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    match stdin {
        Some(text) => crate::cli::run_cancellable_stdin(r.root(), &argv, text.as_bytes(), cancel),
        None => crate::cli::run_cancellable(r.root(), &argv, cancel),
    }
}

/// The commits of a file's history and the path it had in each. The commits that changed
/// the path, merges included (`--full-history --simplify-merges`); where it appears, a
/// rename from any parent continues the history under the old path from that parent.
/// Unlike `--follow`, this sees renames done in merges and history merged in from other
/// branches.
fn file_history(
    r: &Repo,
    scopes: &[String],
    rel: &str,
    first_parent: bool,
    cancel: &CancellationToken,
) -> IdeResult<(HashSet<ObjectId>, HashMap<ObjectId, String>)> {
    let mut ids = HashSet::new();
    let mut paths = HashMap::new();
    let mut starts: std::collections::VecDeque<(Vec<String>, String)> =
        scopes.iter().map(|s| (s.split_whitespace().map(str::to_string).collect(), rel.to_string())).collect();
    let mut started = HashSet::new();
    while let Some((revs, path)) = starts.pop_front() {
        if !started.insert((revs.clone(), path.clone())) {
            continue;
        }
        let mut opts: Vec<String> =
            ["log", "--format=%x00%H", "--name-status", "-z", "--full-history", "--simplify-merges", "--no-follow"]
                .map(String::from)
                .into();
        if first_parent {
            opts.push("--first-parent".into());
        }
        let run = |excluded: &[String]| -> IdeResult<Vec<(ObjectId, Option<char>)>> {
            let mut args = opts.clone();
            let stdin = revision_args(&mut args, &revs, excluded, Some(std::slice::from_ref(&path)));
            Ok(parse_name_status_log(&run_log(r, args, stdin.as_deref(), cancel)?.stdout_str()))
        };
        let records = run(&[])?;
        // Where the file appears its history ends: what is behind that is another file of
        // the same name (a rename continues the history below). The commits of the history
        // are those not behind a creation; the statuses come from the full listing (with
        // its parents excluded a merge shows no changes).
        let created: Vec<ObjectId> = records.iter().filter(|(_, s)| *s == Some('A')).map(|(id, _)| *id).collect();
        let kept: Option<HashSet<ObjectId>> = if created.is_empty() {
            None
        } else {
            let excluded: Vec<String> = created.iter().map(|id| format!("^{id}^@")).collect();
            Some(run(&excluded)?.into_iter().map(|(id, _)| id).collect())
        };
        let mut created = Vec::new();
        for (id, first_status) in records {
            if kept.as_ref().is_some_and(|k| !k.contains(&id)) || !ids.insert(id) {
                continue;
            }
            paths.insert(id, path.clone());
            if first_status == Some('A') {
                created.push(id);
            }
        }
        for commit in created {
            let line = crate::cli::run_cancellable(
                r.root(),
                &["rev-list", "--parents", "-n", "1", "--end-of-options", &commit.to_string()],
                cancel,
            )?
            .stdout_str();
            let parents: Vec<&str> =
                line.split_whitespace().skip(1).take(if first_parent { 1 } else { usize::MAX }).collect();
            for parent in parents {
                if let Some(old) = renamed_from(r, parent, &commit.to_string(), &path, cancel)? {
                    starts.push_back((vec![parent.to_string()], old));
                }
            }
        }
    }
    Ok((ids, paths))
}

/// Whether `rel` is a folder in the commit `id`, or in its parents when it deleted `rel`; `None`
/// when none of them has it. A history that starts at a commit goes by this: the index and the
/// working tree may have another file, a folder or another spelling at the path by now. A file
/// that the commit replaced with a folder counts as the file.
fn folder_at_commit(repo: &gix::Repository, rel: &str, id: ObjectId) -> Option<bool> {
    let commit = repo.find_commit(id).ok()?;
    // A tree that can't be read (a submodule on the way, a shallow or partial clone) lacks the path.
    let is_folder = |id: ObjectId| {
        let tree = repo.try_find_object(id).ok()??.peel_to_tree().ok()?;
        Some(tree.lookup_entry_by_path(Path::new(rel)).ok()??.mode().is_tree())
    };
    std::iter::once(id).chain(commit.parent_ids().map(|p| p.detach())).filter_map(is_folder).min()
}

/// `git log --format=%x00%H --name-status -z`: each commit with the status letter of its
/// first change (none for a merge listed without changes).
fn parse_name_status_log(text: &str) -> Vec<(ObjectId, Option<char>)> {
    let mut out: Vec<(ObjectId, Option<char>)> = Vec::new();
    let mut tokens = text.split('\0');
    while let Some(token) = tokens.next() {
        let token = token.trim_start_matches('\n');
        if let Ok(id) = ObjectId::from_hex(token.as_bytes()) {
            out.push((id, None));
            continue;
        }
        let Some(status) = token.chars().next().filter(|c| c.is_ascii_uppercase()) else { continue };
        if !token[1..].bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let paths = if matches!(status, 'R' | 'C') { 2 } else { 1 };
        for _ in 0..paths {
            tokens.next();
        }
        if let Some(last) = out.last_mut() {
            last.1.get_or_insert(status);
        }
    }
    out
}

/// The path `path` had in `parent` when `commit` renamed it.
fn renamed_from(
    r: &Repo,
    parent: &str,
    commit: &str,
    path: &str,
    cancel: &CancellationToken,
) -> IdeResult<Option<String>> {
    let args = ["diff", "-M", "--name-status", "-z", "--diff-filter=R", "--no-ext-diff", parent, commit, "--"];
    let text = crate::cli::run_cancellable(r.root(), &args, cancel)?.stdout_str();
    let mut tokens = text.split('\0');
    while let Some(status) = tokens.next() {
        if !status.starts_with('R') {
            continue;
        }
        let (Some(old), Some(new)) = (tokens.next(), tokens.next()) else { break };
        if new == path {
            return Ok(Some(old.to_string()));
        }
    }
    Ok(None)
}

/// The log index, locked only around reads and writes: Git runs without it, so commit
/// details and one-commit queries need not wait for a long history walk.
fn lock(index: &std::sync::Mutex<crate::log_index::LogIndex>) -> std::sync::MutexGuard<'_, crate::log_index::LogIndex> {
    index.lock().unwrap_or_else(|p| p.into_inner())
}

pub(crate) fn log(r: &Repo, q: &LogQuery, cancel: &CancellationToken) -> IdeResult<Vec<Commit>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if q.list_only {
        // Its own index: a list neither waits for a Log that is loading nor changes its caches.
        return log_indexed(r, q, cancel, &Default::default());
    }
    let result = if q.summary_only {
        let mut all = q.clone();
        all.skip = 0;
        all.limit = 0;
        all.seek = None;
        all.retain_until = None;
        all.request = None;
        all.stop_at = None;
        let repo = r.gix()?;
        // The view is cached under these decorations: mark it for their HEAD, not the one
        // checked out when the walk ends.
        let (decorations, head, generation) = r.ref_decorations(&repo)?;
        let shallow_vec =
            repo.shallow_commits().map_err(gx)?.map(|ids| ids.iter().copied().collect::<Vec<_>>()).unwrap_or_default();
        let shallow: HashSet<ObjectId> = shallow_vec.iter().copied().collect();
        let query = serde_json::to_string(&all).map_err(gx)?;
        let (key, cached) = {
            let mut index = lock(&r.log_index);
            index.mailmap(&repo, r);
            let key = format!("{query}:{generation}:{}:{shallow_vec:?}", index.mailmap_generation);
            let cached = index.views.get(&key).cloned();
            (key, cached)
        };
        let view = if let Some(cached) = cached {
            cached
        } else {
            // Immutable metadata is reused across roots, filters, merges and ref changes.
            all.request = q.request;
            let rows = std::sync::Arc::new(crate::log_index::IndexedView::new(log_indexed_rows(
                r,
                &all,
                head,
                cancel,
                &r.log_index,
            )?));
            let mut index = lock(&r.log_index);
            if index.views.len() >= 4 {
                index.views.clear();
            }
            index.views.insert(key, rows.clone());
            rows
        };
        let find_pos = |id: &str| {
            ObjectId::from_hex(id.as_bytes())
                .ok()
                .and_then(|oid| view.positions.get(&oid).copied())
                .or_else(|| view.rows.iter().position(|row| row.id.to_string().starts_with(id)))
        };
        let start = q
            .seek
            .as_ref()
            .and_then(|id| find_pos(id))
            .map(|i| i.saturating_sub(if q.limit == 0 { 50 } else { 50.min(q.limit as usize / 2) }))
            .unwrap_or(q.skip as usize);
        let retain = q.retain_until.as_ref().and_then(|id| find_pos(id)).map(|i| i + 1).unwrap_or(0);
        let limit = if q.limit == 0 { usize::MAX } else { (q.limit as usize).max(retain.saturating_sub(start)) };
        let total = view.rows.len() as u32;
        let mut index = lock(&r.log_index);
        let db = index.db().cloned();
        let txn = db.as_ref().and_then(|db| db.begin_read().ok());
        let table = txn.as_ref().and_then(|t| t.open_table(crate::log_index::COMMITS).ok());
        let mut result = Vec::new();
        for (i, row) in view.rows.iter().enumerate().skip(start).take(limit) {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let c = materialize_row(
                &repo,
                &mut index,
                table.as_ref(),
                row,
                &shallow,
                &decorations,
                true,
                Some((i as u32, total)),
            )?;
            let stop = q.stop_at.as_ref() == Some(&c.id);
            result.push(c);
            if stop {
                break;
            }
        }
        // The branch that colours each row, so a shared stretch takes the colour of the branch that
        // outranks the others even when that branch's own commits are outside the page.
        let ids: Vec<ObjectId> = view.rows.iter().skip(start).take(result.len()).map(|row| row.id).collect();
        let containing = index.colour_branches_batch(&repo, &ids, &shallow, cancel)?;
        for (commit, branches) in result.iter_mut().zip(containing) {
            commit.containing_branches = branches;
        }
        Ok(result)
    } else {
        log_indexed(r, q, cancel, &r.log_index)
    };
    lock(&r.log_index).flush();
    result
}

#[allow(clippy::too_many_arguments)]
fn materialize_row(
    repo: &gix::Repository,
    index: &mut crate::log_index::LogIndex,
    table: Option<&redb::ReadOnlyTable<&str, &[u8]>>,
    row: &crate::log_index::IndexedRow,
    shallow: &HashSet<ObjectId>,
    decorations: &HashMap<ObjectId, Vec<String>>,
    summary_only: bool,
    position: Option<(u32, u32)>,
) -> IdeResult<Commit> {
    let record = index.get_with_table(repo, row.id, table)?;
    let mut commit = (*record).clone();
    let parents =
        commit.parents.iter().map(|p| ObjectId::from_hex(p.as_bytes()).map_err(gx)).collect::<IdeResult<Vec<_>>>()?;
    commit.graph_dashed = row.graph_parents.iter().map(|p| !parents.contains(p)).collect();
    commit.dashed = if commit.graph_dashed.iter().any(|d| *d) { commit.graph_dashed.clone() } else { Vec::new() };
    commit.graph_parents = Some(row.graph_parents.iter().map(ToString::to_string).collect());
    if shallow.contains(&row.id) {
        commit.graph_boundary_parents = commit.parents.clone();
    }
    commit.on_current_branch = Some(row.on_current_branch);
    commit.refs = decorations.get(&row.id).cloned().unwrap_or_default();
    commit.history_path = row.history_path.clone();
    if let Some((pos, total)) = position {
        commit.log_position = Some(pos);
        commit.log_total = Some(total);
        let merge_time_ms = row.merge_time_secs as f64 * 1000.0;
        commit.log_merge_time_ms = (merge_time_ms > commit.commit_time_ms).then_some(merge_time_ms);
    }
    if !summary_only {
        commit.message = index.message(repo, row.id)?;
        commit.message_truncated = false;
    }
    Ok(commit)
}

fn update_head_reachable(
    repo: &gix::Repository,
    index: &mut crate::log_index::LogIndex,
    head: Option<ObjectId>,
    cancel: &CancellationToken,
) -> IdeResult<()> {
    let shallow_stamp =
        repo.shallow_file().ok().and_then(|path| std::fs::metadata(path).ok()).and_then(|m| m.modified().ok());
    let stamp = head.map(|id| (id, shallow_stamp));
    if index.head == stamp {
        return Ok(());
    }
    let mut additions = Vec::new();
    let mut cursor = head;
    let old_head = index.head;
    if let (Some((old, old_shallow)), Some(_)) = (old_head, head)
        && old_shallow == shallow_stamp
    {
        while let Some(id) = cursor {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if id == old {
                break;
            }
            let record = index.get(repo, id)?;
            if record.parents.len() != 1 {
                cursor = None;
                break;
            }
            additions.push(id);
            cursor = Some(ObjectId::from_hex(record.parents[0].as_bytes()).map_err(gx)?);
        }
    } else {
        cursor = None;
    }
    if cursor.is_some() && cursor == old_head.map(|(id, _)| id) {
        index.reachable.extend(additions);
        index.head = stamp;
    } else {
        let mut reachable = HashSet::new();
        if let Some(head) = head {
            for item in repo.rev_walk([head]).all().map_err(gx)? {
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                reachable.insert(item.map_err(gx)?.id);
            }
        }
        index.reachable = reachable;
        index.head = stamp;
    }
    Ok(())
}

fn log_indexed(
    r: &Repo,
    q: &LogQuery,
    cancel: &CancellationToken,
    shared: &std::sync::Mutex<crate::log_index::LogIndex>,
) -> IdeResult<Vec<Commit>> {
    let repo = r.gix()?;
    if q.list_only {
        lock(shared).load_mailmap(&repo, r, true);
    } else {
        lock(shared).mailmap(&repo, r);
    }
    let shallow: HashSet<ObjectId> =
        repo.shallow_commits().map_err(gx)?.map(|ids| ids.iter().copied().collect()).unwrap_or_default();
    let (decorations, head, _) = r.ref_decorations(&repo)?;
    let range = q.range.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let revs: Vec<&str> = q.branch.iter().chain(&q.branches).map(|b| b.trim()).filter(|b| !b.is_empty()).collect();
    let ranges: Vec<_> = q.ranges.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    let tips =
        if range.is_some() || (!ranges.is_empty() && revs.is_empty()) { Vec::new() } else { tips(&repo, &revs, head)? };
    let paths: Vec<String> = q
        .path
        .iter()
        .chain(&q.paths)
        .map(|p| r.rel_path(p))
        .collect::<IdeResult<Vec<_>>>()?
        .into_iter()
        .filter(|p| !p.is_empty())
        .collect();
    let authors: Vec<_> =
        q.author.iter().chain(&q.authors).map(|a| a.trim().to_lowercase()).filter(|a| !a.is_empty()).collect();
    if !q.summary_only
        && q.skip == 0
        && q.limit == 1
        && range.is_none()
        && ranges.is_empty()
        && tips.len() == 1
        && paths.is_empty()
        && authors.is_empty()
        && q.text.as_deref().is_none_or(|t| t.trim().is_empty())
        && q.speed_search.as_deref().is_none_or(|t| t.trim().is_empty())
        && !q.no_merges
        && q.since_ms.is_none()
        && q.until_ms.is_none()
    {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let mut guard = lock(shared);
        let index = &mut *guard;
        let id = tips[0];
        if q.list_only {
            let mut commit = (*index.get(&repo, id)?).clone();
            commit.refs = decorations.get(&id).cloned().unwrap_or_default();
            commit.message = index.message(&repo, id)?;
            commit.message_truncated = false;
            return Ok(vec![commit]);
        }
        update_head_reachable(&repo, index, head, cancel)?;
        let record = index.get(&repo, id)?;
        let mut commit = (*record).clone();
        let shown_parents: Vec<String> = if shallow.contains(&id) {
            Vec::new()
        } else {
            commit
                .parents
                .iter()
                .take(if q.first_parent { 1 } else { usize::MAX })
                .filter(|p| {
                    ObjectId::from_hex(p.as_bytes())
                        .ok()
                        .is_some_and(|oid| index.has_cached(&oid) || repo.has_object(oid))
                })
                .cloned()
                .collect()
        };
        commit.graph_dashed = vec![false; shown_parents.len()];
        commit.graph_parents = Some(shown_parents);
        if shallow.contains(&id) {
            commit.graph_boundary_parents = commit.parents.clone();
        }
        commit.on_current_branch = Some(index.reachable.contains(&id));
        commit.refs = decorations.get(&id).cloned().unwrap_or_default();
        commit.message = index.message(&repo, id)?;
        commit.message_truncated = false;
        // The same projection the paged path applies, so a single-commit query carries the
        // branch that colours it too.
        commit.containing_branches =
            index.colour_branches_batch(&repo, &[id], &shallow, cancel)?.pop().unwrap_or_default();
        return Ok(vec![commit]);
    }
    let rows = log_indexed_rows(r, q, head, cancel, shared)?;
    let mut guard = lock(shared);
    let index = &mut *guard;
    let db = index.db().cloned();
    let txn = db.as_ref().and_then(|db| db.begin_read().ok());
    let table = txn.as_ref().and_then(|t| t.open_table(crate::log_index::COMMITS).ok());
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        out.push(materialize_row(&repo, index, table.as_ref(), row, &shallow, &decorations, q.summary_only, None)?);
    }
    if q.list_only {
        for commit in &mut out {
            commit.graph_parents = None;
            commit.graph_boundary_parents.clear();
            commit.on_current_branch = None;
        }
        return Ok(out);
    }
    // The branch that colours each row, so a shared stretch takes the colour of the branch that
    // outranks the others even when that branch's own commits are outside the visible page.
    let ids: Vec<ObjectId> = rows.iter().map(|row| row.id).collect();
    let containing = index.colour_branches_batch(&repo, &ids, &shallow, cancel)?;
    for (commit, branches) in out.iter_mut().zip(containing) {
        commit.containing_branches = branches;
    }
    Ok(out)
}

fn log_indexed_rows(
    r: &Repo,
    q: &LogQuery,
    head: Option<ObjectId>,
    cancel: &CancellationToken,
    shared: &std::sync::Mutex<crate::log_index::LogIndex>,
) -> IdeResult<Vec<crate::log_index::IndexedRow>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let repo = r.gix()?;
    let shallow: HashSet<ObjectId> =
        repo.shallow_commits().map_err(gx)?.map(|ids| ids.iter().copied().collect()).unwrap_or_default();
    let range = q.range.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let revs: Vec<&str> = q.branch.iter().chain(&q.branches).map(|b| b.trim()).filter(|b| !b.is_empty()).collect();
    let ranges: Vec<_> = q.ranges.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    let tips =
        if range.is_some() || (!ranges.is_empty() && revs.is_empty()) { Vec::new() } else { tips(&repo, &revs, head)? };
    if tips.is_empty() && range.is_none() && ranges.is_empty() {
        return Ok(Vec::new());
    }
    let (decorations, _, _) = r.ref_decorations(&repo)?;
    let mut paths: Vec<String> = q
        .path
        .iter()
        .chain(&q.paths)
        .map(|p| r.rel_path(p))
        .collect::<IdeResult<Vec<_>>>()?
        .into_iter()
        .filter(|p| !p.is_empty())
        .collect();
    let mut folder_at_start = None;
    if q.follow
        && let ([rev], [tip]) = (revs.as_slice(), tips.as_slice())
        && ObjectId::from_hex(rev.as_bytes()).is_ok()
        && range.is_none()
        && ranges.is_empty()
        && let [path] = q.path.iter().chain(&q.paths).collect::<Vec<_>>().as_slice()
    {
        let given = r.given_rel_path(path)?;
        folder_at_start = folder_at_commit(&repo, &given, *tip);
        if folder_at_start.is_some() {
            paths = vec![given];
        }
    }
    // A staged rename's history is under the name HEAD has.
    if folder_at_start.is_none()
        && let [path] = paths.as_mut_slice()
        && let Some(committed) = r.committed_path(path)
    {
        *path = committed;
    }
    let range_ids = if let Some(range) = range {
        Some(range_ids(r, range, q.order, q.first_parent, cancel)?)
    } else if !ranges.is_empty() {
        let mut ids = Vec::new();
        let mut seen = HashSet::new();
        for range in &ranges {
            for id in range_ids(r, range, q.order, q.first_parent, cancel)? {
                if seen.insert(id) {
                    ids.push(id);
                }
            }
        }
        if !tips.is_empty() {
            for id in range_ids(
                r,
                &tips.iter().map(ToString::to_string).collect::<Vec<_>>().join(" "),
                q.order,
                q.first_parent,
                cancel,
            )? {
                if seen.insert(id) {
                    ids.push(id);
                }
            }
        }
        Some(sort_shared(&repo, ids, q, &shallow, cancel, shared)?)
    } else {
        None
    };
    let scopes = if let Some(range) = range {
        vec![range.to_string()]
    } else {
        let mut scopes = ranges.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        if !tips.is_empty() {
            scopes.push(tips.iter().map(ToString::to_string).collect::<Vec<_>>().join(" "));
        }
        scopes
    };
    let mut history_paths = HashMap::new();
    let path_ids = if paths.is_empty() {
        None
    } else if q.follow && paths.len() == 1 && !folder_at_start.unwrap_or_else(|| r.root().join(&paths[0]).is_dir()) {
        // Following renames is for a file: a directory gains files all the time, and each
        // creation would cut its history short.
        let (ids, at) = file_history(r, &scopes, &paths[0], q.first_parent, cancel)?;
        history_paths = at;
        Some(ids)
    } else {
        Some(git_select(r, &scopes, &[], &paths, q.first_parent, cancel)?)
    };
    let authors: Vec<_> =
        q.author.iter().chain(&q.authors).map(|a| a.trim().to_lowercase()).filter(|a| !a.is_empty()).collect();
    let mut range_ids_set = range_ids.as_ref().map(|ids| ids.iter().copied().collect::<HashSet<_>>());
    type Walk<'a> = Box<dyn Iterator<Item = IdeResult<ObjectId>> + 'a>;
    let walk: Walk<'_> = if let Some(ids) = range_ids {
        Box::new(ids.into_iter().map(Ok))
    } else if q.summary_only {
        // One guard for both: a concurrent query with another shallow set resets `nodes`.
        let mut guard = lock(shared);
        let ids = guard.graph(&repo, &tips, &shallow, q.first_parent, cancel)?;
        let sorted = sort_subset(&repo, ids, q.order, q.first_parent, &shallow, cancel, &guard.nodes)?;
        drop(guard);
        Box::new(sorted.into_iter().map(Ok))
    } else if repo.is_shallow().unwrap_or(false) || q.request.is_some() {
        // The process can be interrupted even during indegree preparation. Git also
        // respects shallow boundaries while retaining a topological order.
        let mut args = vec![
            "rev-list".to_string(),
            match q.order {
                LogOrder::Topo | LogOrder::Standard => "--topo-order",
                LogOrder::Date => "--date-order",
            }
            .into(),
        ];
        if q.first_parent {
            args.push("--first-parent".into());
        }
        if q.limit > 0
            && q.order != LogOrder::Standard
            && paths.is_empty()
            && q.authors.is_empty()
            && q.author.is_none()
            && q.text.as_deref().is_none_or(|text| text.trim().is_empty())
            && !q.no_merges
            && q.since_ms.is_none()
            && q.until_ms.is_none()
        {
            args.push(format!("--max-count={}", u64::from(q.skip) + u64::from(q.limit)));
        }
        let revs: Vec<_> = tips.iter().map(ToString::to_string).collect();
        let stdin = revision_args(&mut args, &revs, &[], None);
        let result = run_log(r, args, stdin.as_deref(), cancel)?;
        let ids = result
            .stdout_str()
            .lines()
            .map(|line| ObjectId::from_hex(line.as_bytes()).map_err(gx))
            .collect::<IdeResult<Vec<_>>>()?;
        if repo.is_shallow().unwrap_or(false) {
            // A separately bounded walk provides the domain; pagination must never
            // turn a shallow boundary into a connection through a locally present object.
            let mut boundary_args = vec!["rev-list".to_string()];
            let stdin = revision_args(&mut boundary_args, &revs, &[], None);
            let boundaries = run_log(r, boundary_args, stdin.as_deref(), cancel)?;
            range_ids_set = Some(
                boundaries
                    .stdout_str()
                    .lines()
                    .map(|id| ObjectId::from_hex(id.as_bytes()).map_err(gx))
                    .collect::<IdeResult<HashSet<_>>>()?,
            );
        }
        Box::new(ids.into_iter().map(Ok))
    } else {
        use gix::traverse::commit::{Parents, topo};
        let graph = repo.commit_graph_if_enabled().ok().flatten();
        let sorting = match q.order {
            LogOrder::Topo | LogOrder::Standard => topo::Sorting::TopoOrder,
            LogOrder::Date => topo::Sorting::DateOrder,
        };
        let topo = topo::Builder::from_iters(&repo.objects, tips.clone(), None::<Vec<ObjectId>>)
            .sorting(sorting)
            .parents(if q.first_parent { Parents::First } else { Parents::All })
            .with_commit_graph(graph)
            .build()
            .map_err(gx)?;
        Box::new(topo.map(|info| info.map(|i| i.id).map_err(gx)))
    };
    let walk: Walk<'_> = if q.order == LogOrder::Standard {
        let ids = walk.collect::<IdeResult<Vec<_>>>()?;
        Box::new(sort_shared(&repo, ids, q, &shallow, cancel, shared)?.into_iter().map(Ok))
    } else {
        walk
    };
    let text = q.text.as_deref().map(|t| TextFilter::new(r, &scopes, q, t, cancel)).transpose()?.flatten();
    let mut guard = lock(shared);
    let index = &mut *guard;
    // Under the guard that builds the rows: a query run meanwhile (after a branch switch)
    // may have moved the shared set to another HEAD.
    if !q.list_only {
        update_head_reachable(&repo, index, head, cancel)?;
    }
    // A query started before a shallow change may have reset `nodes` to its older set.
    if !q.list_only && index.shallow != shallow {
        index.ensure_nodes(&repo, &tips, &shallow, cancel)?;
    }
    let db = index.db().cloned();
    let txn = db.as_ref().and_then(|db| db.begin_read().ok());
    let table = txn.as_ref().and_then(|t| t.open_table(crate::log_index::COMMITS).ok());
    let mut visibility = Visibility {
        speed_refs: &decorations,
        query: q,
        path_ids,
        range_ids: range_ids_set,
        authors,
        text,
        matches: HashMap::new(),
        projected: HashMap::new(),
        pruned: HashMap::new(),
        cancel,
        index,
        table: table.as_ref(),
        shallow: shallow.clone(),
    };
    let stop_id = q.stop_at.as_deref().and_then(|s| ObjectId::from_hex(s.as_bytes()).ok());
    let unfiltered = visibility.is_unfiltered();
    let mut out = Vec::new();
    let mut skip = q.skip as usize;
    let limit = if q.limit == 0 { usize::MAX } else { q.limit as usize };
    for item in walk {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let id = item?;
        if !unfiltered && !visibility.shows(&repo, id)? {
            continue;
        }
        if skip > 0 {
            skip -= 1;
            continue;
        }
        let (parents, commit_time_secs) = if let Some((parents, time)) = visibility.index.nodes.get(&id) {
            (parents.clone(), *time)
        } else {
            let record = visibility.index.get_with_table(&repo, id, visibility.table)?;
            let parents = record
                .parents
                .iter()
                .map(|p| ObjectId::from_hex(p.as_bytes()).map_err(gx))
                .collect::<IdeResult<Vec<_>>>()?;
            (parents, (record.commit_time_ms / 1000.0) as i64)
        };
        let shown_parents = if q.list_only || shallow.contains(&id) {
            Vec::new()
        } else if unfiltered {
            parents
                .into_iter()
                .take(if q.first_parent { 1 } else { usize::MAX })
                .filter(|oid| visibility.index.has_cached(oid) || repo.has_object(*oid))
                .collect()
        } else {
            visibility.parents(&repo, &parents)?
        };
        let on_current_branch = visibility.index.reachable.contains(&id);
        out.push(crate::log_index::IndexedRow {
            id,
            graph_parents: shown_parents,
            on_current_branch,
            history_path: history_paths.get(&id).cloned(),
            merge_time_secs: commit_time_secs,
        });
        if out.len() >= limit || stop_id == Some(id) {
            break;
        }
    }
    Ok(out)
}

/// Sorts with the shared nodes only when they were built for this query's shallow set.
fn sort_shared(
    repo: &gix::Repository,
    ids: Vec<ObjectId>,
    q: &LogQuery,
    shallow: &HashSet<ObjectId>,
    cancel: &CancellationToken,
    shared: &std::sync::Mutex<crate::log_index::LogIndex>,
) -> IdeResult<Vec<ObjectId>> {
    let guard = lock(shared);
    let empty = HashMap::new();
    let nodes = if &guard.shallow == shallow { &guard.nodes } else { &empty };
    sort_subset(repo, ids, q.order, q.first_parent, shallow, cancel, nodes)
}

/// A ready-node stack gives incoming merge parents priority, while child counts
/// prevent an ancestor shared with another branch from moving ahead of its children.
fn sort_subset(
    repo: &gix::Repository,
    ids: Vec<ObjectId>,
    order: LogOrder,
    first_parent: bool,
    shallow: &HashSet<ObjectId>,
    cancel: &CancellationToken,
    nodes: &HashMap<ObjectId, (Vec<ObjectId>, i64)>,
) -> IdeResult<Vec<ObjectId>> {
    let positions: HashMap<_, _> = ids.iter().enumerate().map(|(i, id)| (*id, i)).collect();
    let mut parents = Vec::with_capacity(ids.len());
    let mut children = vec![0usize; ids.len()];
    let mut times = Vec::with_capacity(ids.len());
    let mut projected: HashMap<ObjectId, Vec<usize>> = HashMap::new();
    let mut pruned: HashMap<ObjectId, Vec<ObjectId>> = HashMap::new();
    let lookup = |id: ObjectId| -> IdeResult<Option<(Vec<ObjectId>, i64)>> {
        if let Some((ps, time)) = nodes.get(&id) {
            return Ok(Some((if shallow.contains(&id) { Vec::new() } else { ps.clone() }, *time)));
        }
        let Ok(commit) = repo.find_commit(id) else { return Ok(None) };
        let parents =
            if shallow.contains(&id) { Vec::new() } else { commit.parent_ids().map(|p| p.detach()).collect() };
        Ok(Some((parents, commit.time().map(|t| t.seconds).unwrap_or(0))))
    };
    for id in &ids {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let (all_parents, time) = if let Some(record) = nodes.get(id) {
            record.clone()
        } else {
            let commit = repo.find_commit(*id).map_err(gx)?;
            (commit.parent_ids().map(|p| p.detach()).collect(), commit.time().map(|t| t.seconds).unwrap_or(0))
        };
        times.push(time);
        let direct: Vec<_> = all_parents
            .into_iter()
            .take(if shallow.contains(id) {
                0
            } else if first_parent {
                1
            } else {
                usize::MAX
            })
            .collect();
        let mut ordered = Vec::with_capacity(direct.len());
        if direct.iter().all(|p| positions.contains_key(p)) {
            for p in direct {
                let pos = positions[&p];
                if !ordered.contains(&pos) {
                    ordered.push(pos);
                }
            }
        } else {
            for parent in direct {
                if let Some(&pos) = positions.get(&parent) {
                    if !ordered.contains(&pos) {
                        ordered.push(pos);
                    }
                    continue;
                }
                let mut stack = vec![(parent, false)];
                while let Some((curr, expanded)) = stack.pop() {
                    if cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    if projected.contains_key(&curr) {
                        continue;
                    }
                    if let Some(&pos) = positions.get(&curr) {
                        projected.insert(curr, vec![pos]);
                    } else if shallow.contains(&curr) || (!nodes.contains_key(&curr) && !repo.has_object(curr)) {
                        projected.insert(curr, Vec::new());
                    } else {
                        let ancestors: Vec<_> = if let Some((ps, _)) = nodes.get(&curr) {
                            ps.iter().take(if first_parent { 1 } else { usize::MAX }).copied().collect()
                        } else {
                            repo.find_commit(curr)
                                .map_err(gx)?
                                .parent_ids()
                                .take(if first_parent { 1 } else { usize::MAX })
                                .map(|p| p.detach())
                                .collect()
                        };
                        if !expanded {
                            let ancestors = without_redundant_parents(ancestors, cancel, &lookup)?;
                            stack.push((curr, true));
                            stack.extend(ancestors.iter().rev().map(|&p| (p, false)));
                            pruned.insert(curr, ancestors);
                        } else {
                            let sources = pruned.remove(&curr).unwrap_or(ancestors);
                            let combined = if sources.len() > 1 {
                                // Projections of several parents overlap: keep the commits not reachable through another.
                                let groups = sources
                                    .iter()
                                    .map(|a| projected.get(a).into_iter().flatten().map(|&p| ids[p]).collect())
                                    .collect();
                                without_redundant_projections(groups, MAX_PROJECTED_PARENTS, cancel, &lookup)?
                                    .iter()
                                    .map(|id| positions[id])
                                    .collect()
                            } else {
                                sources.first().and_then(|a| projected.get(a)).cloned().unwrap_or_default()
                            };
                            projected.insert(curr, combined);
                        }
                    }
                }
                for &pos in projected.get(&parent).into_iter().flatten() {
                    if !ordered.contains(&pos) {
                        ordered.push(pos);
                    }
                }
            }
        }
        for &p in &ordered {
            children[p] += 1;
        }
        parents.push(ordered);
    }
    if order == LogOrder::Standard {
        let (refs, _) = decorations(repo)?;
        let mut remote_names = HashSet::new();
        for reference in repo.references().map_err(gx)?.remote_branches().map_err(gx)?.flatten() {
            if let Some(name) = reference.name().as_bstr().strip_prefix(b"refs/remotes/") {
                remote_names.insert(to_string(name.as_bstr()));
            }
        }
        let priority = |i: usize| {
            let labels = refs.get(&ids[i]);
            let best = labels
                .into_iter()
                .flatten()
                .map(|name| {
                    (
                        if name == "HEAD" {
                            0
                        } else if name == "main" || name == "master" {
                            1
                        } else if name.starts_with("tag: ") {
                            4
                        } else if remote_names.contains(name) {
                            3
                        } else {
                            2
                        },
                        name.clone(),
                    )
                })
                .min()
                .unwrap_or((5, ids[i].to_string()));
            (best, i)
        };
        let mut heads: Vec<_> = (0..ids.len()).filter(|i| children[*i] == 0 || refs.contains_key(&ids[*i])).collect();
        heads.sort_by_key(|i| priority(*i));
        let sorted = crate::bek::sort(&parents, &times, &heads);
        return Ok(sorted.into_iter().map(|i| ids[i]).collect());
    }
    let mut ready: std::collections::BTreeSet<_> =
        children.iter().enumerate().filter_map(|(i, count)| (*count == 0).then_some(i)).collect();
    let mut stack = Vec::new();
    let mut dates = std::collections::BinaryHeap::new();
    if order == LogOrder::Date {
        for &i in &ready {
            dates.push((times[i], std::cmp::Reverse(i)));
        }
    }
    let mut emitted = HashSet::new();
    let mut out = Vec::with_capacity(ids.len());
    while let Some(next) =
        if order == LogOrder::Date { dates.pop().map(|(_, i)| i.0) } else { stack.pop().or_else(|| ready.pop_first()) }
    {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !emitted.insert(next) {
            continue;
        }
        ready.remove(&next);
        out.push(ids[next]);
        let ordered: Vec<_> =
            if order == LogOrder::Topo { parents[next].iter().rev().copied().collect() } else { parents[next].clone() };
        for parent in ordered {
            children[parent] -= 1;
            if children[parent] == 0 {
                ready.insert(parent);
                stack.push(parent);
                if order == LogOrder::Date {
                    dates.push((times[parent], std::cmp::Reverse(parent)));
                }
            }
        }
    }
    Ok(out)
}

/// Visibility and graph projection share exactly the same predicates. Revision parents
/// remain immutable; only graph parents skip hidden commits. Memoisation avoids walking
/// the same hidden ancestry for each visible child, without a truncation limit.
/// How many commits one ancestry check of [`without_redundant_parents`] may walk.
const REDUNDANT_PARENT_WALK: usize = 2_000;
/// How many shown commits a hidden commit's graph parents may project onto.
const MAX_PROJECTED_PARENTS: usize = 8;

/// `parents` of a commit the graph hides, without those that are ancestors of another of them:
/// whatever such a parent leads to is reached through the other one too. Without this, hiding the
/// merges of a pull-request history (`M_k = merge(M_k-1, F_k)`) projects every merge onto all older
/// features, so the projection grows with each merge and a long history never finishes.
/// `lookup` gives a commit's parents and time (`None`: not available). Walks skip commits older
/// than the parents they look for and stop after [`REDUNDANT_PARENT_WALK`] commits per parent;
/// when unsure a parent is kept.
fn without_redundant_parents(
    parents: Vec<ObjectId>,
    cancel: &CancellationToken,
    lookup: impl FnMut(ObjectId) -> IdeResult<Option<(Vec<ObjectId>, i64)>>,
) -> IdeResult<Vec<ObjectId>> {
    without_redundant_projections(parents.into_iter().map(|p| vec![p]).collect(), usize::MAX, cancel, lookup)
}

/// The union of `groups`, in order, without the commits that are ancestors of another of them.
/// Commits within one group are taken as already free of each other's ancestors (the projections of
/// a hidden commit's parents), so each group walks back once, only as far as the oldest commit of
/// the other groups. At most `limit` commits are kept, the newest: hiding the merges of a history
/// with hundreds of pull requests open at a time otherwise links every commit to all of them, and
/// No Merges never finished loading (#11403).
fn without_redundant_projections(
    groups: Vec<Vec<ObjectId>>,
    limit: usize,
    cancel: &CancellationToken,
    mut lookup: impl FnMut(ObjectId) -> IdeResult<Option<(Vec<ObjectId>, i64)>>,
) -> IdeResult<Vec<ObjectId>> {
    let (mut parents, mut group_of) = (Vec::new(), Vec::new());
    let mut seen = HashSet::new();
    for (g, group) in groups.iter().enumerate() {
        for &id in group {
            if seen.insert(id) {
                parents.push(id);
                group_of.push(g);
            }
        }
    }
    if parents.len() < 2 {
        return Ok(parents);
    }
    let mut times = Vec::with_capacity(parents.len());
    for p in &parents {
        times.push(lookup(*p)?.map(|(_, t)| t));
    }
    let index: HashMap<ObjectId, usize> = parents.iter().enumerate().map(|(i, p)| (*p, i)).collect();
    let mut keep = vec![true; parents.len()];
    for g in 0..groups.len() {
        let starts: Vec<ObjectId> =
            (0..parents.len()).filter(|&i| group_of[i] == g && keep[i]).map(|i| parents[i]).collect();
        let others = (0..parents.len()).filter(|&i| group_of[i] != g && keep[i]);
        let Some(floor) = others.filter_map(|i| times[i]).min() else { continue };
        if starts.is_empty() {
            continue;
        }
        // Reachability is transitive: a commit reached from any start is expanded once.
        let budget = REDUNDANT_PARENT_WALK * starts.len();
        let mut visited: HashSet<ObjectId> = starts.iter().copied().collect();
        let (mut stack, mut walked) = (starts, 0);
        while let Some(id) = stack.pop() {
            if walked >= budget {
                break;
            }
            walked += 1;
            if walked % 1024 == 0 && cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let Some((ps, time)) = lookup(id)? else { continue };
            if time < floor {
                continue;
            }
            for p in ps {
                if let Some(&i) = index.get(&p)
                    && times[i].is_some()
                {
                    keep[i] = false;
                }
                if visited.insert(p) {
                    stack.push(p);
                }
            }
        }
    }
    let mut kept: Vec<usize> = (0..parents.len()).filter(|&i| keep[i]).collect();
    if kept.len() > limit {
        kept.sort_by_key(|&i| std::cmp::Reverse(times[i].unwrap_or(i64::MAX)));
        for &i in &kept[limit..] {
            keep[i] = false;
        }
    }
    let mut keep = keep.into_iter();
    parents.retain(|_| keep.next().unwrap_or(true));
    Ok(parents)
}

struct Visibility<'a> {
    speed_refs: &'a HashMap<ObjectId, Vec<String>>,
    query: &'a LogQuery,
    path_ids: Option<HashSet<ObjectId>>,
    range_ids: Option<HashSet<ObjectId>>,
    authors: Vec<String>,
    text: Option<TextFilter>,
    matches: HashMap<ObjectId, bool>,
    projected: HashMap<ObjectId, Vec<ObjectId>>,
    /// The parents a hidden commit projects through, between its two visits.
    pruned: HashMap<ObjectId, Vec<ObjectId>>,
    cancel: &'a CancellationToken,
    index: &'a mut crate::log_index::LogIndex,
    table: Option<&'a redb::ReadOnlyTable<&'static str, &'static [u8]>>,
    shallow: HashSet<ObjectId>,
}

impl Visibility<'_> {
    fn is_unfiltered(&self) -> bool {
        self.path_ids.is_none()
            && self.range_ids.is_none()
            && !self.query.no_merges
            && self.query.since_ms.is_none()
            && self.query.until_ms.is_none()
            && self.query.speed_search.is_none()
            && self.authors.is_empty()
            && self.text.is_none()
    }

    fn shows(&mut self, repo: &gix::Repository, id: ObjectId) -> IdeResult<bool> {
        if self.cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if let Some(shown) = self.matches.get(&id) {
            return Ok(*shown);
        }
        let shown = if (!self.index.has_cached(&id) && !repo.has_object(id))
            || self.path_ids.as_ref().is_some_and(|ids| !ids.contains(&id))
            || self.range_ids.as_ref().is_some_and(|ids| !ids.contains(&id))
        {
            false
        } else if self.authors.is_empty()
            && self.query.speed_search.is_none()
            && self.text.is_none()
            && let Some((parents, time_s)) = self.index.nodes.get(&id)
        {
            let time = (*time_s as f64) * 1000.0;
            !(self.query.no_merges && parents.len() > 1)
                && self.query.since_ms.is_none_or(|s| time >= s)
                && self.query.until_ms.is_none_or(|u| time < u)
        } else {
            let commit = self.index.get_with_table(repo, id, self.table)?;
            let time = commit.commit_time_ms;
            !(self.query.no_merges && commit.parents.len() > 1)
                && self.query.since_ms.is_none_or(|s| time >= s)
                && self.query.until_ms.is_none_or(|u| time < u)
                && self.query.speed_search.as_ref().is_none_or(|query| {
                    let mut columns =
                        vec![commit.summary.clone(), self.speed_refs.get(&id).cloned().unwrap_or_default().join(" ")];
                    if self.query.search_fields.iter().any(|f| f == "author") {
                        columns.push(commit.author.clone());
                    }
                    if self.query.search_fields.iter().any(|f| f == "hash") {
                        columns.push(commit.short_id.clone());
                    }
                    query.to_lowercase().split_whitespace().all(|word| {
                        columns.iter().any(|column| {
                            let mut chars = word.chars().peekable();
                            for c in column.to_lowercase().chars() {
                                if chars.peek() == Some(&c) {
                                    chars.next();
                                }
                            }
                            chars.peek().is_none()
                        })
                    })
                })
                && (self.authors.is_empty() || {
                    let name = commit.author.to_lowercase();
                    let email = commit.email.to_lowercase();
                    self.authors.iter().any(|a| {
                        if self.query.authors_exact {
                            crate::log_index::matches_user(a, &name, &email)
                        } else {
                            name.contains(a.as_str()) || email.contains(a.as_str())
                        }
                    })
                })
                && match &self.text {
                    Some(text) => text.matches(repo, self.index, id)?,
                    None => true,
                }
        };
        self.matches.insert(id, shown);
        Ok(shown)
    }

    /// `parents` of a hidden commit without those reachable through another of them.
    fn prune(&mut self, repo: &gix::Repository, groups: Vec<Vec<ObjectId>>, limit: usize) -> IdeResult<Vec<ObjectId>> {
        let (index, table, shallow) = (&mut *self.index, self.table, &self.shallow);
        without_redundant_projections(groups, limit, self.cancel, |id| {
            if let Some((ps, time)) = index.nodes.get(&id) {
                return Ok(Some((if shallow.contains(&id) { Vec::new() } else { ps.clone() }, *time)));
            }
            if !index.has_cached(&id) && !repo.has_object(id) {
                return Ok(None);
            }
            let commit = index.get_with_table(repo, id, table)?;
            let parents = if shallow.contains(&id) {
                Vec::new()
            } else {
                commit.parents.iter().map(|p| ObjectId::from_hex(p.as_bytes()).map_err(gx)).collect::<IdeResult<_>>()?
            };
            Ok(Some((parents, (commit.commit_time_ms / 1000.0) as i64)))
        })
    }

    fn parents(&mut self, repo: &gix::Repository, parents: &[ObjectId]) -> IdeResult<Vec<ObjectId>> {
        let parents = if self.query.first_parent { &parents[..parents.len().min(1)] } else { parents };
        let mut out = Vec::new();
        for parent in parents {
            // Iterative postorder: a long hidden chain must not consume the call stack.
            let mut stack = vec![(*parent, false)];
            while let Some((id, expanded)) = stack.pop() {
                if self.projected.contains_key(&id) {
                    continue;
                }
                if self.shows(repo, id)? {
                    self.projected.insert(id, vec![id]);
                } else if !self.index.has_cached(&id) && !repo.has_object(id) {
                    self.projected.insert(id, Vec::new());
                } else {
                    let ancestors = if self.shallow.contains(&id) {
                        Vec::new()
                    } else if let Some((ps, _)) = self.index.nodes.get(&id) {
                        ps.iter().take(if self.query.first_parent { 1 } else { usize::MAX }).copied().collect()
                    } else {
                        let commit = self.index.get_with_table(repo, id, self.table)?;
                        commit
                            .parents
                            .iter()
                            .take(if self.query.first_parent { 1 } else { usize::MAX })
                            .map(|p| ObjectId::from_hex(p.as_bytes()).map_err(gx))
                            .collect::<IdeResult<Vec<_>>>()?
                    };
                    if !expanded {
                        let ancestors =
                            self.prune(repo, ancestors.into_iter().map(|p| vec![p]).collect(), usize::MAX)?;
                        stack.push((id, true));
                        stack.extend(ancestors.iter().rev().map(|p| (*p, false)));
                        self.pruned.insert(id, ancestors);
                    } else {
                        let sources = self.pruned.remove(&id).unwrap_or(ancestors);
                        let nearest = if sources.len() > 1 {
                            // Projections of several parents overlap: keep the commits not reachable through another.
                            let groups =
                                sources.iter().map(|p| self.projected.get(p).cloned().unwrap_or_default()).collect();
                            self.prune(repo, groups, MAX_PROJECTED_PARENTS)?
                        } else {
                            sources.first().and_then(|p| self.projected.get(p)).cloned().unwrap_or_default()
                        };
                        self.projected.insert(id, nearest);
                    }
                }
            }
            for ancestor in &self.projected[parent] {
                if !out.contains(ancestor) {
                    out.push(*ancestor);
                }
            }
        }
        Ok(out)
    }
}

/// Commit ids of a revision range (`A..B`, `A...B`, `^A B`…), topologically ordered, via
/// `git rev-list` so every rev syntax git understands (`@{u}`, `HEAD~3`) works.
fn range_ids(
    r: &Repo,
    range: &str,
    order: LogOrder,
    first_parent: bool,
    cancel: &CancellationToken,
) -> IdeResult<Vec<ObjectId>> {
    let mut args: Vec<String> =
        ["rev-list", if order == LogOrder::Date { "--date-order" } else { "--topo-order" }].map(String::from).into();
    if first_parent {
        args.push("--first-parent".into());
    }
    let mut revs = Vec::new();
    for part in range.split_whitespace() {
        if part.starts_with('-') {
            return Err(ide_core::IdeError::invalid(format!("invalid revision range '{range}'")));
        }
        revs.push(part.to_string());
    }
    let stdin = revision_args(&mut args, &revs, &[], None);
    let out = run_log(r, args, stdin.as_deref(), cancel)?;
    out.stdout_str()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| ObjectId::from_hex(l.trim().as_bytes()).map_err(gx))
        .collect()
}

/// Starting points of the walk: the given revisions, or HEAD + all branches. `HEAD` is `head`,
/// the one the query's decorations label.
fn tips(repo: &gix::Repository, revs: &[&str], head: Option<ObjectId>) -> IdeResult<Vec<ObjectId>> {
    let mut tips = Vec::new();
    if !revs.is_empty() {
        let (refs, _) = decorations(repo)?;
        let branches: Vec<_> = refs
            .iter()
            .flat_map(|(id, names)| {
                names
                    .iter()
                    .filter(|name| *name != "HEAD" && !name.starts_with("tag: "))
                    .map(move |name| (name.as_str(), *id))
            })
            .collect();
        let mut excludes = Vec::new();
        let includes: Vec<_> = revs.iter().filter(|rev| !rev.starts_with('-')).collect();
        for rev in revs.iter().filter_map(|rev| rev.strip_prefix('-')) {
            let re = if branches.iter().any(|(name, _)| *name == rev) {
                None
            } else {
                Some(
                    regex_lite::Regex::new(&format!("^(?:{rev})$"))
                        .map_err(|e| IdeError::invalid(format!("invalid branch pattern: {e}")))?,
                )
            };
            excludes.push((rev, re));
        }
        if includes.is_empty() {
            for (name, id) in &branches {
                if !excludes.iter().any(|(exact, re)| name == exact || re.as_ref().is_some_and(|re| re.is_match(name)))
                    && !tips.contains(id)
                {
                    tips.push(*id);
                }
            }
        }
        for rev in includes {
            if excludes.iter().any(|(exact, re)| *rev == *exact || re.as_ref().is_some_and(|re| re.is_match(rev))) {
                continue;
            }
            if *rev == "HEAD" {
                let id = head.ok_or_else(|| IdeError::not_found("unknown revision HEAD: no commit is checked out"))?;
                if !tips.contains(&id) {
                    tips.push(id);
                }
                continue;
            }
            match resolve(repo, rev) {
                Ok(id) => {
                    let commit = repo.find_object(id).map_err(gx)?.peel_to_commit().map_err(gx)?;
                    if !tips.contains(&commit.id) {
                        tips.push(commit.id);
                    }
                }
                Err(error) => {
                    let re = regex_lite::Regex::new(&format!("^(?:{rev})$")).map_err(|_| error.clone())?;
                    let matches: Vec<_> = branches
                        .iter()
                        .filter(|(name, _)| {
                            re.is_match(name)
                                && !excludes
                                    .iter()
                                    .any(|(exact, re)| name == exact || re.as_ref().is_some_and(|re| re.is_match(name)))
                        })
                        .collect();
                    if matches.is_empty() && !rev.chars().any(|c| ".*+?[]()|^$".contains(c)) {
                        return Err(error);
                    }
                    for (_, id) in matches {
                        if !tips.contains(id) {
                            tips.push(*id);
                        }
                    }
                }
            }
        }
        return Ok(tips);
    }
    tips.extend(head);
    let platform = repo.references().map_err(gx)?;
    for iter in
        [platform.local_branches().map_err(gx)?, platform.remote_branches().map_err(gx)?, platform.tags().map_err(gx)?]
    {
        for reference in iter {
            let Ok(mut reference) = reference else { continue };
            if let Ok(id) = reference.peel_to_id() {
                let id = id.detach();
                if !tips.contains(&id) && repo.find_commit(id).is_ok() {
                    tips.push(id);
                }
            }
        }
    }
    Ok(tips)
}

#[cfg(test)]
thread_local!(static DECORATION_SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) });

/// How many times this thread listed all refs.
#[cfg(test)]
pub(crate) fn decorations_scans() -> usize {
    DECORATION_SCANS.get()
}

type RefLabels = HashMap<ObjectId, Vec<String>>;

/// Commit id → decoration labels, and the HEAD they label.
pub(crate) fn decorations(repo: &gix::Repository) -> IdeResult<(RefLabels, Option<ObjectId>)> {
    #[cfg(test)]
    DECORATION_SCANS.set(DECORATION_SCANS.get() + 1);
    let mut map: HashMap<ObjectId, Vec<String>> = HashMap::new();
    let head = repo.head_id().ok().map(|id| id.detach());
    if let Some(id) = head {
        map.entry(id).or_default().push("HEAD".to_string());
    }
    let platform = repo.references().map_err(gx)?;
    for reference in platform.all().map_err(gx)? {
        let Ok(mut reference) = reference else { continue };
        let full = reference.name().as_bstr().to_owned();
        let label = if let Some(n) = full.strip_prefix(b"refs/heads/").or_else(|| full.strip_prefix(b"refs/remotes/")) {
            to_string(n.as_bstr())
        } else if let Some(n) = full.strip_prefix(b"refs/tags/") {
            format!("tag: {}", to_string(n.as_bstr()))
        } else {
            continue;
        };
        // Symbolic references are aliases of the branches they point at, not branches of their
        // own; the graph takes a remote's `HEAD` from the branches that reach a commit instead.
        if reference.target().try_name().is_some() {
            continue;
        }
        let Ok(id) = reference.peel_to_id() else { continue };
        map.entry(id.detach()).or_default().push(label);
    }
    Ok((map, head))
}

pub(crate) fn commit_files(r: &Repo, rev: &str) -> IdeResult<Vec<ChangedFile>> {
    let repo = r.gix()?;
    Ok(first_parent_changes(&repo, rev)?.files)
}

struct CommitChanges {
    id: ObjectId,
    parent: Option<ObjectId>,
    files: Vec<ChangedFile>,
}

/// A commit's id, its first parent and the trees of both (`None` for a root commit).
fn commit_trees<'r>(
    repo: &'r gix::Repository,
    rev: &str,
) -> IdeResult<(ObjectId, Option<ObjectId>, gix::Tree<'r>, Option<gix::Tree<'r>>)> {
    let id = resolve(repo, rev)?;
    let commit = repo.find_object(id).map_err(gx)?.peel_to_commit().map_err(gx)?;
    let id = commit.id;
    let parent = commit.parent_ids().next().map(|p| p.detach());
    let new_tree = commit.tree().map_err(gx)?;
    let old_tree = match parent {
        Some(p) => Some(repo.find_commit(p).map_err(gx)?.tree().map_err(gx)?),
        None => None,
    };
    Ok((id, parent, new_tree, old_tree))
}

/// What `rev` did to the one file `path` (its path after the change) relative to the first parent,
/// as `commit_files` lists it, without reading the changes of the commit's other files: a modified
/// or deleted file is read off the two trees, and only an added one is checked for a rename, against
/// the commit's deletions. `None` when the commit left the file as it was.
pub(crate) fn commit_file_change(r: &Repo, rev: &str, path: &str) -> IdeResult<Option<ChangedFile>> {
    let repo = r.gix()?;
    let (_, _, new_tree, old_tree) = commit_trees(&repo, rev)?;
    let blob_at = |tree: Option<&gix::Tree<'_>>| -> IdeResult<Option<(gix::object::tree::EntryMode, ObjectId)>> {
        let Some(tree) = tree else { return Ok(None) };
        let entry = tree.lookup_entry_by_path(Path::new(path)).map_err(gx)?;
        Ok(entry.filter(|e| !e.mode().is_tree()).map(|e| (e.mode(), e.oid().to_owned())))
    };
    let (new, old) = (blob_at(Some(&new_tree))?, blob_at(old_tree.as_ref())?);
    let (kind, old_path, link_tree) = match (new, old) {
        (None, None) => return Ok(None),
        (Some(n), Some(o)) if n == o => return Ok(None),
        (Some(_), Some(_)) => (ChangeKind::Modified, None, Some(&new_tree)),
        // A deleted link is described as it was in the parent.
        (None, Some(_)) => (ChangeKind::Deleted, None, old_tree.as_ref()),
        (Some(_), None) => match renamed_source(&repo, old_tree.as_ref(), &new_tree, path)? {
            Some(source) => (ChangeKind::Renamed, Some(source), Some(&new_tree)),
            None => (ChangeKind::Added, None, Some(&new_tree)),
        },
    };
    let is_link = new.or(old).is_some_and(|(mode, _)| mode.is_link());
    let link = if is_link { link_tree.and_then(|t| link_target(&repo, t, path)) } else { None };
    Ok(Some(ChangedFile { path: path.to_string(), kind, old_path, link, version: None }))
}

/// The path the added file `path` was renamed from in the commit: the rename search of
/// `first_parent_changes`, run over this file and the commit's deletions only.
fn renamed_source(
    repo: &gix::Repository,
    old_tree: Option<&gix::Tree<'_>>,
    new_tree: &gix::Tree<'_>,
    path: &str,
) -> IdeResult<Option<String>> {
    use gix::diff::tree::visit::Change as V;
    use gix::object::tree::diff::ChangeDetached as C;
    let Some(old_tree) = old_tree else { return Ok(None) };
    // Without rewrites this lists the changed entries cheaply: equal subtrees are skipped.
    let mut opts = gix::diff::Options::default();
    opts.track_path();
    let mut tracker = gix::diff::rewrites::Tracker::new(gix::diff::Rewrites::default());
    let mut deletions = false;
    for change in repo.diff_tree_to_tree(Some(old_tree), Some(new_tree), Some(opts)).map_err(gx)? {
        match change {
            C::Deletion { location, entry_mode, id, .. } if !entry_mode.is_tree() => {
                deletions = true;
                tracker.try_push_change(V::Deletion { entry_mode, oid: id, relation: None }, location.as_ref());
            }
            C::Addition { location, entry_mode, id, .. } if !entry_mode.is_tree() && location == path.as_bytes() => {
                tracker.try_push_change(V::Addition { entry_mode, oid: id, relation: None }, location.as_ref());
            }
            _ => {}
        }
    }
    if !deletions {
        return Ok(None);
    }
    let mut cache = repo.diff_resource_cache_for_tree_diff().map_err(gx)?;
    let mut source = None;
    tracker
        .emit(
            |dest, from| {
                if let Some(from) = from.filter(|_| dest.location == path.as_bytes()) {
                    source = Some(to_string(from.location));
                }
                std::ops::ControlFlow::Continue(())
            },
            &mut cache,
            &repo.objects,
            |_| Ok::<(), std::convert::Infallible>(()),
        )
        .map_err(gx)?;
    Ok(source)
}

/// Files changed by `rev` relative to its first parent (renames detected), sorted by path.
fn first_parent_changes(repo: &gix::Repository, rev: &str) -> IdeResult<CommitChanges> {
    let (id, parent, new_tree, old_tree) = commit_trees(repo, rev)?;
    let mut opts = gix::diff::Options::default();
    opts.track_path().track_rewrites(Some(gix::diff::Rewrites::default()));
    let changes = repo.diff_tree_to_tree(old_tree.as_ref(), Some(&new_tree), Some(opts)).map_err(gx)?;
    let version = |mode: gix::object::tree::EntryMode, id: ObjectId| Some(format!("{:06o}:{id}", mode.value()));
    let mut out = Vec::new();
    for change in changes {
        use gix::object::tree::diff::ChangeDetached as C;
        let (mut file, link) = match change {
            C::Addition { location, entry_mode, id, .. } if !entry_mode.is_tree() => (
                ChangedFile {
                    path: to_string(location.as_ref()),
                    kind: ChangeKind::Added,
                    old_path: None,
                    link: None,
                    version: version(entry_mode, id),
                },
                entry_mode.is_link(),
            ),
            C::Deletion { location, entry_mode, .. } if !entry_mode.is_tree() => (
                ChangedFile {
                    path: to_string(location.as_ref()),
                    kind: ChangeKind::Deleted,
                    old_path: None,
                    link: None,
                    version: None,
                },
                entry_mode.is_link(),
            ),
            C::Modification { location, entry_mode, id, .. } if !entry_mode.is_tree() => (
                ChangedFile {
                    path: to_string(location.as_ref()),
                    kind: ChangeKind::Modified,
                    old_path: None,
                    link: None,
                    version: version(entry_mode, id),
                },
                entry_mode.is_link(),
            ),
            C::Rewrite { source_location, location, entry_mode, id, copy, .. } if !entry_mode.is_tree() => (
                ChangedFile {
                    path: to_string(location.as_ref()),
                    kind: if copy { ChangeKind::Added } else { ChangeKind::Renamed },
                    old_path: Some(to_string(source_location.as_ref())),
                    link: None,
                    version: version(entry_mode, id),
                },
                entry_mode.is_link(),
            ),
            _ => continue,
        };
        if link {
            // A deleted link is described as it was in the parent.
            let tree = if file.kind == ChangeKind::Deleted { old_tree.as_ref() } else { Some(&new_tree) };
            file.link = tree.and_then(|t| link_target(repo, t, &file.path));
        }
        out.push(file);
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(CommitChanges { id, parent, files: out })
}

/// One file's change accumulated over several commits.
struct Merged {
    /// Commit before the first change and the file's path there; `None` when it was added.
    before: Option<(String, String)>,
    /// Commit of the last change; `None` when it was deleted.
    after: Option<String>,
    path: String,
    /// The last change's link target, when the entry is a symbolic link.
    link: Option<crate::LinkTarget>,
}

/// Combined changes of `commits` (oldest first), merged like IDEA merges a multi-commit Git
/// Log selection: per file, the state before the first selected commit that touched it ↔
/// after the last one, following renames. Files added and then deleted drop out.
pub(crate) fn commits_changes(r: &Repo, commits: &[String]) -> IdeResult<Vec<RevisionChange>> {
    let repo = r.gix()?;
    merge_commit_changes(&repo, commits, &CancellationToken::new())
}

pub(crate) fn commit_selection_changes(
    r: &Repo,
    commits: &[String],
    cancel: &CancellationToken,
) -> IdeResult<Vec<RevisionChange>> {
    let repo = r.gix()?;
    if commits.len() <= 1 {
        return merge_commit_changes(&repo, commits, cancel);
    }
    let mut ids = Vec::with_capacity(commits.len());
    let mut seen = HashSet::new();
    for rev in commits {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let id = resolve(&repo, rev)?;
        let id = repo.find_object(id).map_err(gx)?.peel_to_commit().map_err(gx)?.id;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    let shallow = repo.shallow_commits().map_err(gx)?.map(|ids| ids.iter().copied().collect()).unwrap_or_default();
    let ordered = sort_subset(&repo, ids, LogOrder::Topo, false, &shallow, cancel, &HashMap::new())?;
    let commits: Vec<_> = ordered.into_iter().rev().map(|id| id.to_string()).collect();
    merge_commit_changes(&repo, &commits, cancel)
}

fn merge_commit_changes(
    repo: &gix::Repository,
    commits: &[String],
    cancel: &CancellationToken,
) -> IdeResult<Vec<RevisionChange>> {
    let mut merged: Vec<Merged> = Vec::new();
    let mut seen = HashSet::new();
    for rev in commits {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let c = first_parent_changes(repo, rev)?;
        if !seen.insert(c.id) {
            continue;
        }
        let id = c.id.to_string();
        for f in c.files {
            let from = match f.kind {
                ChangeKind::Renamed => f.old_path.as_deref().unwrap_or(&f.path),
                _ => &f.path,
            };
            // A live entry at the path this change starts from, else a deleted one being re-added.
            let existing = merged
                .iter()
                .position(|m| m.after.is_some() && m.path == from)
                .or_else(|| merged.iter().position(|m| m.after.is_none() && m.path == f.path));
            let i = existing.unwrap_or_else(|| {
                let before = match (f.kind, c.parent) {
                    (ChangeKind::Added, _) | (_, None) => None,
                    (_, Some(p)) => Some((p.to_string(), from.to_owned())),
                };
                merged.push(Merged { before, after: None, path: f.path.clone(), link: None });
                merged.len() - 1
            });
            let entry = &mut merged[i];
            entry.after = (f.kind != ChangeKind::Deleted).then(|| id.clone());
            entry.path = f.path;
            entry.link = f.link;
        }
    }
    let mut out: Vec<RevisionChange> = merged
        .into_iter()
        .filter_map(|m| {
            let (kind, path, old_path) = match (&m.before, &m.after) {
                (None, None) => return None,
                (None, Some(_)) => (ChangeKind::Added, m.path, None),
                (Some((_, old)), None) => (ChangeKind::Deleted, old.clone(), None),
                (Some((_, old)), Some(_)) if *old != m.path => (ChangeKind::Renamed, m.path, Some(old.clone())),
                (Some(_), Some(_)) => (ChangeKind::Modified, m.path, None),
            };
            Some(RevisionChange {
                path,
                kind,
                old_path,
                before: m.before.map(|(rev, _)| rev),
                after: m.after,
                link: m.link,
            })
        })
        .collect();
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{LogSignature, LogSignatureCache, SIGNATURE_TTL, log_indexed, revision_args};
    use gix::ObjectId;
    use std::time::{Duration, Instant};

    #[test]
    fn signature_cache_expires_and_ignores_results_from_before_refresh() {
        let mut cache = LogSignatureCache::default();
        let id = ObjectId::from_hex(b"0000000000000000000000000000000000000001").unwrap();
        let now = Instant::now();
        let entry = |code: &str| {
            [(
                id,
                LogSignature {
                    code: code.into(),
                    signer: String::new(),
                    key: String::new(),
                    fingerprint: String::new(),
                },
            )]
            .into()
        };
        let before_refresh = cache.generation;
        cache.store(before_refresh, now, entry("E"));
        assert_eq!(cache.get(&id, now + SIGNATURE_TTL - Duration::from_millis(1)).unwrap().code, "E");
        assert!(cache.get(&id, now + SIGNATURE_TTL).is_none());

        cache.clear();
        let refreshed = now + Duration::from_secs(1);
        cache.store(cache.generation, refreshed, entry("G"));
        cache.store(before_refresh, refreshed, entry("E"));
        cache.store(cache.generation, now, entry("E"));
        assert_eq!(cache.get(&id, refreshed).unwrap().code, "G");
    }

    #[test]
    fn the_single_commit_path_checks_for_cancellation() {
        let tmp = tempfile::tempdir().unwrap();
        let args = "-c user.name=t -c user.email=t@example.com -c commit.gpgsign=false commit -q --allow-empty -m one";
        for args in ["init -q", args] {
            let status = std::process::Command::new("git").args(args.split(' ')).current_dir(tmp.path()).status();
            assert!(status.unwrap().success());
        }
        let repo = crate::Repo::discover(tmp.path()).unwrap().unwrap();
        let query = crate::LogQuery { limit: 1, list_only: true, ..Default::default() };
        let cancel = ide_core::CancellationToken::new();
        assert_eq!(log_indexed(&repo, &query, &cancel, &Default::default()).unwrap().len(), 1);
        cancel.cancel();
        let error = log_indexed(&repo, &query, &cancel, &Default::default()).unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
    }

    #[test]
    fn small_revision_walks_keep_their_arguments() {
        let revs = vec!["HEAD".into(), "^HEAD~2".into()];
        let paths = vec!["src/[literal] file.rs".into()];
        for paths in [None, Some(paths.as_slice())] {
            for excluded in [vec![], vec!["^HEAD~1^@".into()]] {
                let mut args = vec!["log".into()];
                let stdin = revision_args(&mut args, &revs, &excluded, paths);
                let mut expected = vec!["log"];
                if !excluded.is_empty() {
                    expected.push("--stdin");
                }
                expected.extend(["--end-of-options", "HEAD", "^HEAD~2"]);
                if paths.is_some() {
                    expected.extend(["--", ":(literal)src/[literal] file.rs"]);
                }
                assert_eq!(args, expected);
                assert_eq!(stdin, (!excluded.is_empty()).then(|| "^HEAD~1^@\n".to_string()));
            }
        }
    }

    #[test]
    fn revisions_and_paths_share_one_budget() {
        let revs = vec!["a".repeat(4084)];
        let mut paths = vec!["b".repeat(4084)];
        let mut args = vec!["log".into()];
        assert_eq!(revision_args(&mut args, &revs, &[], Some(&paths)), None);
        paths[0].push('b');
        let mut args = vec!["log".into()];
        assert_eq!(
            revision_args(&mut args, &revs, &[], Some(&paths)),
            Some(format!("{}\n--\n:(literal){}\n", revs[0], paths[0]))
        );
        let excluded = vec!["^HEAD".into()];
        let mut args = vec!["log".into()];
        let stdin = revision_args(&mut args, &revs, &excluded, Some(&paths));
        assert_eq!(args, ["log", "--stdin", "--end-of-options"]);
        assert_eq!(stdin, Some(format!("{}\n^HEAD\n--\n:(literal){}\n", revs[0], paths[0])));
    }

    #[test]
    fn large_revision_walks_preserve_input_order_and_exclusions() {
        let revs = vec!["HEAD".into(); 600];
        let excluded = vec!["^HEAD~2".into()];
        let mut args = vec!["rev-list".into(), "--date-order".into()];
        let stdin = revision_args(&mut args, &revs, &excluded, None);
        assert_eq!(args, ["rev-list", "--date-order", "--stdin", "--end-of-options"]);
        assert_eq!(stdin, Some("HEAD\n".repeat(600) + "^HEAD~2\n"));
    }
}
