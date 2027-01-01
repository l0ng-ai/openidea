//! Immutable commit metadata, persisted by object id. Ref decorations and graph
//! projections are deliberately never cached as commit metadata.

use crate::Commit;
use crate::repo::{commit_encoding, commit_text, gx, to_string};
use gix::ObjectId;
use gix::bstr::ByteSlice;
use ide_core::IdeResult;
use redb::{Database, ReadOnlyTable, ReadableDatabase, TableDefinition};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::SystemTime;

// v3: summaries follow git's subject (the first paragraph on one line), not the first line.
// v4 and messages v2: text is decoded from the encoding the commit names, not always UTF-8.
// v5: subjects preserve indentation and Unicode spaces like git log --format=%s.
pub(crate) const COMMITS: TableDefinition<&str, &[u8]> = TableDefinition::new("summaries-v5");
const STALE_COMMITS: [TableDefinition<&str, &[u8]>; 3] =
    [TableDefinition::new("summaries-v2"), TableDefinition::new("summaries-v3"), TableDefinition::new("summaries-v4")];
const MESSAGES: TableDefinition<&str, &str> = TableDefinition::new("messages-v2");
const STALE_MESSAGES: TableDefinition<&str, &str> = TableDefinition::new("messages-v1");
const MAX_MEMORY_COMMITS: usize = 4096;
const MAX_MEMORY_MESSAGES: usize = 1024;
const MAX_DIRTY_BATCH: usize = 16_384;
/// redb's page cache, which otherwise grows to 1 GiB per repository. Hot commits are already
/// kept in `memory`.
const DB_CACHE_BYTES: usize = 32 * 1024 * 1024;

pub(crate) struct IndexedRow {
    pub id: ObjectId,
    pub graph_parents: Vec<ObjectId>,
    pub on_current_branch: bool,
    pub history_path: Option<String>,
    pub merge_time_secs: i64,
}

pub(crate) struct IndexedView {
    pub rows: Vec<IndexedRow>,
    pub positions: HashMap<ObjectId, usize>,
}
impl IndexedView {
    pub fn new(mut rows: Vec<IndexedRow>) -> Self {
        let mut positions = HashMap::with_capacity(rows.len());
        let mut latest = i64::MIN;
        // Compute priority across the whole log so it stays the same on every page.
        for (i, row) in rows.iter_mut().enumerate().rev() {
            latest = latest.max(row.merge_time_secs);
            row.merge_time_secs = latest;
            positions.insert(row.id, i);
        }
        Self { rows, positions }
    }
}

type NodeEntry = (Vec<ObjectId>, i64);

#[derive(Default)]
pub(crate) struct LogIndex {
    opened: bool,
    db: Option<Arc<Database>>,
    memory: HashMap<ObjectId, Arc<Commit>>,
    messages: HashMap<ObjectId, String>,
    dirty: Vec<Arc<Commit>>,
    dirty_messages: Vec<(String, String)>,
    pub head: Option<(ObjectId, Option<SystemTime>)>,
    pub reachable: HashSet<ObjectId>,
    pub views: HashMap<String, Arc<IndexedView>>,
    pub nodes: HashMap<ObjectId, NodeEntry>,
    pub shallow: HashSet<ObjectId>,
    /// `.mailmap` as of `mailmap_stamp`: kept out of the caches, so an edit shows on the next
    /// Log refresh without a restart.
    mailmap: gix::mailmap::Snapshot,
    mailmap_stamp: Vec<(PathBuf, Option<(SystemTime, u64)>)>,
    /// Bumped when the mailmap is reloaded: views filtered by author belong to one mapping.
    pub mailmap_generation: u64,
}

impl LogIndex {
    pub fn db(&self) -> Option<&Arc<Database>> {
        self.db.as_ref()
    }

    pub fn has_cached(&self, id: &ObjectId) -> bool {
        self.memory.contains_key(id) || self.nodes.contains_key(id)
    }

    /// Populates `self.nodes` in post-order so a node is inserted only after all of
    /// its ancestors are in `self.nodes` (preserving completeness across cancellations).
    pub fn ensure_nodes(
        &mut self,
        repo: &gix::Repository,
        tips: &[ObjectId],
        shallow: &HashSet<ObjectId>,
        cancel: &ide_core::CancellationToken,
    ) -> IdeResult<()> {
        if &self.shallow != shallow {
            self.nodes.clear();
            self.shallow = shallow.clone();
        }
        if tips.iter().all(|id| self.nodes.contains_key(id)) {
            return Ok(());
        }
        let cg = repo.commit_graph_if_enabled().ok().flatten();
        let db = self.db.clone();
        let mut txn = db.as_ref().and_then(|db| db.begin_read().ok());
        let mut table = txn.as_ref().and_then(|t| t.open_table(COMMITS).ok());
        if table.is_none() {
            // A fresh database has no table yet: the read transaction can't serve the walk,
            // and holding it across `flush()` keeps redb from reusing pages.
            txn = None;
        }
        let mut stack: Vec<(ObjectId, Option<NodeEntry>)> =
            tips.iter().copied().filter(|id| !self.nodes.contains_key(id)).map(|id| (id, None)).collect();
        let mut visiting: HashSet<ObjectId> = HashSet::new();
        while let Some((id, state)) = stack.pop() {
            if self.dirty.len() >= MAX_DIRTY_BATCH {
                // Without a commit-graph the walk stores a record for every commit; a read
                // transaction held across those writes keeps redb from reusing old pages.
                drop(table.take());
                drop(txn);
                self.flush();
                txn = db.as_ref().and_then(|db| db.begin_read().ok());
                table = txn.as_ref().and_then(|t| t.open_table(COMMITS).ok());
            }
            if cancel.is_cancelled() {
                return Err(ide_core::IdeError::cancelled());
            }
            if let Some(entry) = state {
                visiting.remove(&id);
                self.nodes.insert(id, entry);
                continue;
            }
            if self.nodes.contains_key(&id) || !visiting.insert(id) {
                continue;
            }
            let (parents, time) = if let Some(cg_commit) = cg.as_ref().and_then(|g| g.commit_by_id(id)) {
                let parents = if shallow.contains(&id) {
                    Vec::new()
                } else {
                    let g = cg.as_ref().unwrap();
                    cg_commit
                        .iter_parents()
                        .map(|p| p.map(|pos| g.id_at(pos).to_owned()).map_err(gx))
                        .collect::<IdeResult<Vec<_>>>()?
                };
                (parents, cg_commit.committer_timestamp() as i64)
            } else {
                let record = self.get_with_table(repo, id, table.as_ref())?;
                let parents = if shallow.contains(&id) {
                    Vec::new()
                } else {
                    record
                        .parents
                        .iter()
                        .map(|s| ObjectId::from_hex(s.as_bytes()).map_err(gx))
                        .collect::<IdeResult<Vec<_>>>()?
                };
                (parents, (record.commit_time_ms / 1000.0) as i64)
            };
            stack.push((id, Some((parents.clone(), time))));
            for parent in parents.into_iter().rev() {
                if !self.nodes.contains_key(&parent) && !visiting.contains(&parent) {
                    stack.push((parent, None));
                }
            }
        }
        drop(table);
        drop(txn);
        if self.dirty.len() >= MAX_DIRTY_BATCH {
            self.flush();
        }
        Ok(())
    }

    /// A permanent DAG: refresh discovers only new objects, then joins arbitrary
    /// changed tips against known ancestry. Reachability is recomputed for resets/deleted refs.
    pub fn graph(
        &mut self,
        repo: &gix::Repository,
        tips: &[ObjectId],
        shallow: &HashSet<ObjectId>,
        first_parent: bool,
        cancel: &ide_core::CancellationToken,
    ) -> IdeResult<Vec<ObjectId>> {
        self.ensure_nodes(repo, tips, shallow, cancel)?;
        let mut seen = HashSet::new();
        let mut ids = Vec::new();
        let mut pending = tips.to_vec();
        while let Some(id) = pending.pop() {
            if !seen.insert(id) {
                continue;
            }
            ids.push(id);
            if let Some((parents, _)) = self.nodes.get(&id) {
                pending.extend(parents.iter().take(if first_parent { 1 } else { usize::MAX }).rev().copied());
            }
        }
        Ok(ids)
    }

    /// Non-symbolic local and remote branches whose tip can reach each commit in `commits`.
    pub fn containing_branches_batch(
        &mut self,
        repo: &gix::Repository,
        commits: &[ObjectId],
        shallow: &HashSet<ObjectId>,
        cancel: &ide_core::CancellationToken,
    ) -> IdeResult<Vec<Vec<String>>> {
        if commits.is_empty() {
            return Ok(Vec::new());
        }
        let branch_tips = self.branch_tips(repo, false)?;
        let mut unique_tips: Vec<ObjectId> = Vec::new();
        for (_, _, id) in &branch_tips {
            if !unique_tips.contains(id) {
                unique_tips.push(*id);
            }
        }
        self.ensure_nodes(repo, &unique_tips, shallow, cancel)?;
        let mut out = Vec::with_capacity(commits.len());
        for chunk in commits.chunks(64) {
            let mut reaches: HashMap<ObjectId, u64> = HashMap::new();
            let mut stack: Vec<(ObjectId, bool)> = Vec::new();
            for &tip in &unique_tips {
                if reaches.contains_key(&tip) {
                    continue;
                }
                stack.push((tip, false));
                while let Some((node, expanded)) = stack.pop() {
                    if cancel.is_cancelled() {
                        return Err(ide_core::IdeError::cancelled());
                    }
                    if reaches.contains_key(&node) {
                        continue;
                    }
                    if !expanded {
                        stack.push((node, true));
                        if let Some((parents, _)) = self.nodes.get(&node) {
                            for &p in parents.iter().rev() {
                                if !reaches.contains_key(&p) {
                                    stack.push((p, false));
                                }
                            }
                        }
                    } else {
                        let mut mask = 0u64;
                        for (bit, &target) in chunk.iter().enumerate() {
                            if node == target {
                                mask |= 1u64 << bit;
                            }
                        }
                        if let Some((parents, _)) = self.nodes.get(&node) {
                            for &p in parents {
                                mask |= reaches.get(&p).copied().unwrap_or(0);
                            }
                        }
                        reaches.insert(node, mask);
                    }
                }
            }
            for (bit, &target) in chunk.iter().enumerate() {
                if !self.nodes.contains_key(&target) {
                    out.push(Vec::new());
                    continue;
                }
                let flag = 1u64 << bit;
                let mut names: Vec<String> = branch_tips
                    .iter()
                    .filter(|(_, _, tip)| (reaches.get(tip).copied().unwrap_or(0) & flag) != 0)
                    .map(|(_, name, _)| name.clone())
                    .collect();
                names.sort();
                names.dedup();
                out.push(names);
            }
        }
        Ok(out)
    }

    /// The branch that colours each commit in the graph: among those whose own first-parent line
    /// reaches it, the one the branch order ranks first (see [`colour_rank`]). The first-parent
    /// line is the spine a branch stands for, without the side branches merged into it, so a small
    /// branch that was merged into `main` keeps its own colour instead of taking `main`'s.
    ///
    /// Only that one is returned: old commits are on every branch, and a repository can have
    /// thousands, which multiplied by the rows of a page is gigabytes in the Git Log.
    pub fn colour_branches_batch(
        &mut self,
        repo: &gix::Repository,
        commits: &[ObjectId],
        shallow: &HashSet<ObjectId>,
        cancel: &ide_core::CancellationToken,
    ) -> IdeResult<Vec<Vec<String>>> {
        if commits.is_empty() {
            return Ok(Vec::new());
        }
        // A remote's symbolic `HEAD` names the branch it points at and is what the graph colours
        // that stretch by, so it is kept here; the details panel lists branches only.
        let mut branch_tips = self.branch_tips(repo, true)?;
        branch_tips.sort_unstable();
        let tips: Vec<ObjectId> = branch_tips.iter().map(|(_, _, id)| *id).collect();
        self.ensure_nodes(repo, &tips, shallow, cancel)?;
        // Branches in order: where one meets a commit already taken, the rest of its line is taken
        // too, so each commit is walked once however many branches and rows there are.
        let mut colours: HashMap<ObjectId, usize> = HashMap::new();
        for (branch, &tip) in tips.iter().enumerate() {
            let mut next = Some(tip);
            while let Some(id) = next.filter(|id| !colours.contains_key(id)) {
                if cancel.is_cancelled() {
                    return Err(ide_core::IdeError::cancelled());
                }
                let Some((parents, _)) = self.nodes.get(&id) else { break };
                #[cfg(test)]
                COLOUR_STEPS.set(COLOUR_STEPS.get() + 1);
                colours.insert(id, branch);
                next = parents.first().copied();
            }
        }
        Ok(commits
            .iter()
            .map(|id| colours.get(id).map(|&branch| branch_tips[branch].1.clone()).into_iter().collect())
            .collect())
    }

    /// Rank, name and tip commit of the local and remote branches.
    fn branch_tips(&self, repo: &gix::Repository, symbolic: bool) -> IdeResult<Vec<(u8, String, ObjectId)>> {
        let mut branch_tips = Vec::new();
        let platform = repo.references().map_err(gx)?;
        for reference in platform.all().map_err(gx)? {
            let Ok(mut reference) = reference else { continue };
            if !symbolic && reference.target().try_name().is_some() {
                continue;
            }
            let full = reference.name().as_bstr().to_owned();
            let Some(short) = full.strip_prefix(b"refs/heads/").or_else(|| full.strip_prefix(b"refs/remotes/")) else {
                continue;
            };
            let label = to_string(short.as_bstr());
            let Ok(id) = reference.peel_to_id().map(|id| id.detach()) else { continue };
            if !self.nodes.contains_key(&id) && repo.find_commit(id).is_err() {
                continue;
            }
            branch_tips.push((colour_rank(&label, full.starts_with(b"refs/remotes/")), label, id));
        }
        Ok(branch_tips)
    }

    pub fn open(&mut self, dir: &Path) {
        if self.opened {
            return;
        }
        self.opened = true;
        // Several windows can read the same worktree; redb permits one owning
        // handle per file, shared here rather than silently disabling its index.
        static DATABASES: OnceLock<Mutex<HashMap<std::path::PathBuf, Weak<Database>>>> = OnceLock::new();
        let path = dir.join("commits.redb");
        let mut databases = DATABASES.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner());
        self.db = databases.get(&path).and_then(Weak::upgrade).or_else(|| {
            let db = Arc::new(
                std::fs::create_dir_all(dir)
                    .ok()
                    .and_then(|_| Database::builder().set_cache_size(DB_CACHE_BYTES).create(&path).ok())?,
            );
            drop_stale_tables(&db);
            databases.insert(path, Arc::downgrade(&db));
            Some(db)
        });
    }

    pub fn get(&mut self, repo: &gix::Repository, id: ObjectId) -> IdeResult<Arc<Commit>> {
        self.get_with_table(repo, id, None)
    }

    /// Reloads the mailmap when one of [`crate::Repo::mailmap_files`] changed since
    /// the last read, so a Log refresh applies an edit with no restart. Called once per top-level
    /// operation, not per commit.
    pub(crate) fn mailmap(&mut self, repo: &gix::Repository, r: &crate::Repo) {
        let dirty = r.mailmap_dirty.swap(false, std::sync::atomic::Ordering::Acquire);
        self.load_mailmap(repo, r, dirty);
    }

    /// [`Self::mailmap`] without taking the watcher's mark, which is for the shared index.
    pub(crate) fn load_mailmap(&mut self, repo: &gix::Repository, r: &crate::Repo, dirty: bool) {
        let files = r.mailmap_files();
        let stamp: Vec<_> = files.iter().cloned().zip(crate::repo::stamp(&files)).collect();
        if dirty || stamp != self.mailmap_stamp {
            // gix opens relative mailmap.file paths from the process directory. Point its
            // in-memory snapshot at the same worktree-relative file we watch.
            let mut repo = repo.clone();
            if let Ok(Some(path)) = repo.config_snapshot().trusted_path("mailmap.file")
                && path.is_relative()
                && let Some(file) = files.get(1)
                && let Ok(path) = gix::path::into_bstr(file.as_path())
            {
                let _ = repo.config_snapshot_mut().set_value(&gix::config::tree::Mailmap::FILE, path.as_ref());
            }
            self.mailmap = repo.open_mailmap();
            self.mailmap_stamp = stamp;
            self.mailmap_generation += 1;
        }
    }

    /// The commit with the author mapped through `.mailmap`, as `git log --format=%aN` shows it.
    /// Caches keep the raw values: the mapping is applied on read, so it never goes stale.
    fn mailmapped(&self, commit: Arc<Commit>) -> Arc<Commit> {
        if let Some(mapped) = self.mailmap.try_resolve(gix::actor::SignatureRef {
            name: commit.author.as_bytes().as_bstr(),
            email: commit.email.as_bytes().as_bstr(),
            time: "",
        }) {
            let mut out = (*commit).clone();
            out.author = to_string(mapped.name.as_bstr());
            out.email = to_string(mapped.email.as_bstr());
            return Arc::new(out);
        }
        commit
    }

    pub fn get_with_table(
        &mut self,
        repo: &gix::Repository,
        id: ObjectId,
        open_table: Option<&ReadOnlyTable<&str, &[u8]>>,
    ) -> IdeResult<Arc<Commit>> {
        if let Some(commit) = self.memory.get(&id) {
            return Ok(self.mailmapped(commit.clone()));
        }
        let key = id.to_string();
        let cached = if let Some(table) = open_table {
            table
                .get(key.as_str())
                .ok()
                .flatten()
                .and_then(|v| serde_json::from_slice::<Commit>(v.value()).ok())
                .filter(|c| c.id == key)
        } else {
            self.db.as_ref().and_then(|db| {
                let txn = db.begin_read().ok()?;
                let table = txn.open_table(COMMITS).ok()?;
                let value = table.get(key.as_str()).ok()??;
                serde_json::from_slice::<Commit>(value.value()).ok().filter(|c| c.id == key)
            })
        };
        let commit = if let Some(commit) = cached {
            Arc::new(commit)
        } else {
            let commit = repo.find_commit(id).map_err(gx)?;
            let author = commit.author().map_err(gx)?;
            let committer = commit.committer().map_err(gx)?;
            let encoding = commit_encoding(&commit);
            let text = |bytes: &[u8]| commit_text(bytes.trim().as_bstr(), encoding);
            let message = commit_text(commit.message_raw_sloppy(), encoding);
            let summary_text = subject(message.as_bytes().as_bstr());
            let message_truncated = message.trim_end() != summary_text;
            let record = Arc::new(Commit {
                id: key.clone(),
                short_id: key[..key.len().min(8)].to_string(),
                parents: commit.parent_ids().map(|p| p.to_string()).collect(),
                graph_parents: None,
                graph_dashed: Vec::new(),
                dashed: Vec::new(),
                on_current_branch: None,
                containing_branches: Vec::new(),
                author: text(author.name),
                email: text(author.email),
                committer: text(committer.name),
                committer_email: text(committer.email),
                time_ms: author.time().map(|t| t.seconds as f64 * 1000.0).unwrap_or(0.0),
                commit_time_ms: committer.time().map(|t| t.seconds as f64 * 1000.0).unwrap_or(0.0),
                summary: summary_text.clone(),
                message: summary_text,
                message_truncated,
                history_path: None,
                log_position: None,
                log_total: None,
                log_merge_time_ms: None,
                graph_boundary_parents: Vec::new(),
                refs: Vec::new(),
            });
            if self.db.is_some() {
                self.dirty.push(record.clone());
                if open_table.is_none() && self.dirty.len() >= MAX_DIRTY_BATCH {
                    self.flush();
                }
            }
            record
        };
        // Keep hot pages in memory; older metadata stays in the persistent index.
        if self.memory.len() >= MAX_MEMORY_COMMITS {
            self.memory.clear();
        }
        self.memory.insert(id, commit.clone());
        Ok(self.mailmapped(commit))
    }

    pub fn message(&mut self, repo: &gix::Repository, id: ObjectId) -> IdeResult<String> {
        if let Some(message) = self.messages.get(&id) {
            return Ok(message.clone());
        }
        let key = id.to_string();
        let cached = self.db.as_ref().and_then(|db| {
            let txn = db.begin_read().ok()?;
            let table = txn.open_table(MESSAGES).ok()?;
            Some(table.get(key.as_str()).ok()??.value().to_string())
        });
        let message = if let Some(message) = cached {
            message
        } else {
            let commit = repo.find_commit(id).map_err(gx)?;
            let message = commit_text(commit.message_raw_sloppy(), commit_encoding(&commit)).trim_end().to_string();
            if self.db.is_some() {
                self.dirty_messages.push((key, message.clone()));
            }
            message
        };
        if self.messages.len() >= MAX_MEMORY_MESSAGES {
            self.messages.clear();
        }
        self.messages.insert(id, message.clone());
        Ok(message)
    }

    pub fn flush(&mut self) {
        if !self.dirty.is_empty() || !self.dirty_messages.is_empty() {
            let result = (|| -> Result<(), Box<dyn std::error::Error>> {
                let Some(db) = &self.db else {
                    return Ok(());
                };
                let txn = db.begin_write()?;
                {
                    let mut table = txn.open_table(COMMITS)?;
                    for commit in &self.dirty {
                        let bytes = serde_json::to_vec(commit.as_ref())?;
                        table.insert(commit.id.as_str(), bytes.as_slice())?;
                    }
                }
                {
                    let mut table = txn.open_table(MESSAGES)?;
                    for (id, message) in &self.dirty_messages {
                        table.insert(id.as_str(), message.as_str())?;
                    }
                }
                txn.commit()?;
                Ok(())
            })();
            if let Err(error) = result {
                tracing::warn!("Git log cache write failed: {error}");
            }
            self.dirty_messages.clear();
            self.dirty.clear();
        }
        if self.memory.len() > MAX_MEMORY_COMMITS {
            self.memory.clear();
        }
    }
}

pub(crate) fn normalize_user(user: &str) -> String {
    user.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

pub(crate) fn matches_user(query: &str, name: &str, email: &str) -> bool {
    let query_name = query.split('<').next().unwrap_or(query).trim();
    let query_email = query.split('<').nth(1).map(|s| s.trim_end_matches('>')).unwrap_or(query);
    let target =
        [normalize_user(name), normalize_user(email), normalize_user(email.split('@').next().unwrap_or(email))];
    [query_name, query_email, query_email.split('@').next().unwrap_or(query_email)]
        .iter()
        .any(|alias| target.contains(&normalize_user(alias)))
}

/// git's subject (`%s`, `git log --oneline`): the message's first paragraph on one line.
/// Git strips trailing spaces, tabs and CR from each line. Unicode spaces are part of the subject.
pub(crate) fn subject(message: &gix::bstr::BStr) -> String {
    let lines =
        message.lines().map(|l| l.trim_end_with(|c| matches!(c, ' ' | '\t' | '\r'))).skip_while(|l| l.is_empty());
    let paragraph: Vec<String> = lines.take_while(|l| !l.is_empty()).map(|l| to_string(l.as_bstr())).collect();
    paragraph.join(" ")
}

/// Drops tables an older version wrote, so outdated summaries don't stay on disk.
/// The branch order of the graph's colours, as `refKindRank` in the frontend's `graph.ts`: the main
/// branch of `origin`, other remote branches, the local main branch, other local branches.
fn colour_rank(name: &str, remote: bool) -> u8 {
    match (remote, name) {
        (true, "origin/main" | "origin/master") => 0,
        (true, _) => 1,
        (false, "main" | "master") => 2,
        (false, _) => 3,
    }
}

fn drop_stale_tables(db: &Database) {
    let Ok(txn) = db.begin_write() else { return };
    let mut dropped = false;
    for table in STALE_COMMITS {
        dropped |= txn.delete_table(table).unwrap_or(false);
    }
    dropped |= txn.delete_table(STALE_MESSAGES).unwrap_or(false);
    if dropped {
        let _ = txn.commit();
    }
}

// Commits `colour_branches_batch` walked on this thread.
#[cfg(test)]
thread_local!(static COLOUR_STEPS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) });

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(dir)
            .args([
                "-c",
                "init.defaultBranch=main",
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn commit(dir: &Path, file: &str, msg: &str) -> ObjectId {
        std::fs::write(dir.join(file), msg).unwrap();
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-qm", msg]);
        ObjectId::from_hex(git(dir, &["rev-parse", "HEAD"]).as_bytes()).unwrap()
    }

    #[test]
    fn postorder_ensure_nodes_and_containing_branches_stay_complete_across_partial_state() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        let c0 = commit(dir, "a.txt", "c0");
        let c1 = commit(dir, "a.txt", "c1");
        let c2 = commit(dir, "a.txt", "c2");
        git(dir, &["branch", "feature", &c1.to_string()]);
        let repo = gix::open(dir).unwrap();
        let shallow = HashSet::new();
        let mut index = LogIndex::default();

        // Populate up to c1 first, then ensure c2 reuses c0..c1 and completes up to c2.
        index.ensure_nodes(&repo, &[c1], &shallow, &ide_core::CancellationToken::new()).unwrap();
        assert!(index.nodes.contains_key(&c0) && index.nodes.contains_key(&c1));
        assert!(!index.nodes.contains_key(&c2));

        let cancel = ide_core::CancellationToken::new();
        cancel.cancel();
        assert!(index.ensure_nodes(&repo, &[c2], &shallow, &cancel).is_err());
        assert!(!index.nodes.contains_key(&c2));

        let branches = index
            .containing_branches_batch(&repo, &[c0, c1, c2], &shallow, &ide_core::CancellationToken::new())
            .unwrap();
        assert_eq!(branches[0], vec!["feature".to_string(), "main".to_string()]);
        assert_eq!(branches[1], vec!["feature".to_string(), "main".to_string()]);
        assert_eq!(branches[2], vec!["main".to_string()]);
    }

    #[test]
    fn old_trimmed_summaries_are_rebuilt_on_open() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        let id = commit(dir, "a.txt", "  Indented");
        let repo = gix::open(dir).unwrap();
        let mut old = LogIndex::default().get(&repo, id).unwrap().as_ref().clone();
        old.summary = "Indented".to_owned();
        old.message = old.summary.clone();
        {
            let db = Database::create(dir.join("commits.redb")).unwrap();
            let txn = db.begin_write().unwrap();
            let table = TableDefinition::<&str, &[u8]>::new("summaries-v4");
            txn.open_table(table)
                .unwrap()
                .insert(old.id.as_str(), serde_json::to_vec(&old).unwrap().as_slice())
                .unwrap();
            txn.commit().unwrap();
        }
        let mut index = LogIndex::default();
        index.open(dir);
        assert!(index.db.is_some());
        assert_eq!(index.get(&repo, id).unwrap().summary, "  Indented");
    }

    #[test]
    fn summary_is_git_subject_first_paragraph_on_one_line() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        let messages = [
            // The reporter's template: one paragraph of field lines (#3680).
            "[所属项目]:能力平台-订单\n[发布版本]:v1.2\n[需求单号]:REQ-1\n[需求描述]:导出\n[修改内容]:修复",
            "Subject only",
            "Subject\n\nBody that stays in the details",
            "Wrapped subject\ncontinues here\n\nBody",
            "Summary\n\u{a0}\ncontinued\n\nBody",
            "  Indented subject\n",
            "\u{3000}Title\u{3000}\nNext line\n\nBody",
            "CRLF subject\r\nsecond line\r\n\r\nBody",
            "Ends at a blank line\n   \t\nBody",
            "\n\n  Leading blank lines  \nand   indent kept\n",
            "Trailing spaces   \n",
        ];
        let mut ids = Vec::new();
        for (i, message) in messages.iter().enumerate() {
            std::fs::write(dir.join("a.txt"), i.to_string()).unwrap();
            std::fs::write(dir.join(".git/msg.txt"), message).unwrap();
            git(dir, &["add", "-A"]);
            git(dir, &["commit", "-q", "--cleanup=verbatim", "-F", ".git/msg.txt"]);
            ids.push(ObjectId::from_hex(git(dir, &["rev-parse", "HEAD"]).as_bytes()).unwrap());
        }
        let repo = gix::open(dir).unwrap();
        let mut index = LogIndex::default();
        for (id, message) in ids.iter().zip(messages) {
            // Keep the test helper's trim() from hiding spaces in the subject.
            let formatted = git(dir, &["log", "-1", "--format=[%s]", &id.to_string()]);
            let expected = &formatted[1..formatted.len() - 1];
            let commit = index.get(&repo, *id).unwrap();
            assert_eq!(commit.summary, expected, "{message:?}");
            assert_eq!(commit.message_truncated, message.trim_end() != expected, "{message:?}");
        }
        assert_eq!(index.get(&repo, ids[0]).unwrap().summary, messages[0].replace('\n', " "));
    }

    /// Commits with a per-command author identity, next to the shared `git()` helper's defaults.
    fn git_as(dir: &Path, name: &str, email: &str, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(dir)
            .args([
                "-c",
                "init.defaultBranch=main",
                "-c",
                &format!("user.name={name}"),
                "-c",
                &format!("user.email={email}"),
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn user_filter_follows_a_mailmap_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        std::fs::write(dir.join("a.txt"), "hello\n").unwrap();
        git(dir, &["add", "a.txt"]);
        git_as(dir, "Canonical Name", "canonical@example.com", &["commit", "-qm", "canonical"]);
        git_as(dir, "Variant Name", "variant@example.com", &["commit", "--allow-empty", "-qm", "variant"]);
        let repo = crate::Repo::discover(dir).unwrap().unwrap();
        // The query the Log's User filter sends.
        let canonical = crate::LogQuery {
            authors: vec!["Canonical Name <canonical@example.com>".into()],
            authors_exact: true,
            summary_only: true,
            ..Default::default()
        };
        assert_eq!(repo.log(&canonical).unwrap().len(), 1);
        std::fs::write(
            dir.join(".mailmap"),
            "Canonical Name <canonical@example.com> Variant Name <variant@example.com>\n",
        )
        .unwrap();
        assert_eq!(repo.log(&canonical).unwrap().len(), 2);

        // A watcher event is authoritative even when the writer preserves size and mtime.
        let file = ide_core::canonicalize(dir).unwrap().join(".mailmap");
        let modified = std::fs::metadata(&file).unwrap().modified().unwrap();
        std::fs::write(&file, "Different Name <different@example.com> Variant Name <variant@example.com>\n").unwrap();
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(modified).unwrap();
        assert!(repo.mailmap_changed(&[file]));
        assert_eq!(repo.log(&canonical).unwrap().len(), 1);
    }

    #[test]
    fn a_commit_list_leaves_the_log_index_and_its_mailmap_change_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("repo");
        std::fs::create_dir(&dir).unwrap();
        git(&dir, &["init", "-q"]);
        let first = commit(&dir, "a.txt", "first");
        let second = commit(&dir, "a.txt", "second");
        let repo = crate::Repo::discover(&dir).unwrap().unwrap();
        repo.enable_log_index(&tmp.path().join("cache"));
        let range = crate::LogQuery {
            range: Some(format!("{first}..HEAD")),
            list_only: true,
            limit: 1000,
            ..Default::default()
        };
        let one = crate::LogQuery { list_only: true, limit: 1, ..Default::default() };
        for list in [range, one] {
            let index = repo.log_index.lock().unwrap();
            std::thread::scope(|scope| {
                let (done, listed) = std::sync::mpsc::channel();
                let (repo, list) = (&repo, &list);
                scope.spawn(move || done.send(repo.log(list).unwrap()));
                let listed = listed.recv_timeout(std::time::Duration::from_secs(20));
                // Before the assertions: a list that waits for the index must fail, not hang.
                drop(index);
                assert_eq!(listed.expect("the list waited for the Log index")[0].id, second.to_string());
            });
        }
        assert!(
            repo.mailmap_dirty.load(std::sync::atomic::Ordering::Acquire),
            "the list took the mailmap change meant for the Log"
        );
    }

    #[test]
    fn user_filter_follows_an_edit_of_the_file_mailmap_file_names() {
        check_configured_mailmap(false);
        check_configured_mailmap(true);
    }

    fn check_configured_mailmap(relative: bool) {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("repo");
        std::fs::create_dir(&dir).unwrap();
        let dir = dir.as_path();
        git(dir, &["init", "-q"]);
        git_as(dir, "Canonical Name", "canonical@example.com", &["commit", "--allow-empty", "-qm", "canonical"]);
        git_as(dir, "Variant Name", "variant@example.com", &["commit", "--allow-empty", "-qm", "variant"]);
        let mailmap = if relative { dir } else { tmp.path() }.join("authors.map");
        std::fs::write(&mailmap, "# none yet\n").unwrap();
        git(dir, &["config", "mailmap.file", if relative { "authors.map" } else { mailmap.to_str().unwrap() }]);
        let repo = crate::Repo::discover(dir).unwrap().unwrap();
        // Restricted Mode reads no repository config, `mailmap.file` included.
        repo.set_execution_allowed(true);
        let canonical = crate::LogQuery {
            authors: vec!["Canonical Name <canonical@example.com>".into()],
            authors_exact: true,
            summary_only: true,
            ..Default::default()
        };
        assert_eq!(repo.log(&canonical).unwrap().len(), 1);
        std::fs::write(&mailmap, "Canonical Name <canonical@example.com> Variant Name <variant@example.com>\n")
            .unwrap();
        let commits = repo.log(&canonical).unwrap();
        assert_eq!(commits.iter().map(|c| c.author.as_str()).collect::<Vec<_>>(), ["Canonical Name", "Canonical Name"]);
    }

    #[test]
    fn mailmap_shows_canonical_authors_and_refreshes_after_an_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        git(dir, &["init", "-q"]);
        std::fs::write(
            dir.join(".mailmap"),
            "Canonical Name <canonical@example.com> Variant Name <variant@example.com>\n",
        )
        .unwrap();
        std::fs::write(dir.join("a.txt"), "hello\n").unwrap();
        git(dir, &["add", "a.txt"]);
        git_as(dir, "Variant Name", "variant@example.com", &["commit", "-qm", "variant"]);
        git_as(dir, "Other Name", "other@example.com", &["commit", "--allow-empty", "-qm", "other"]);

        let repo = crate::Repo::discover(dir).unwrap().unwrap();
        // Annotate blame resolves `.mailmap` natively, matching the Log's Author column.
        let blamed = repo.blame(&dir.join("a.txt"), None, None, encoding_rs::UTF_8).unwrap();
        assert_eq!(blamed.iter().map(|l| l.author.as_str()).collect::<Vec<_>>(), ["Canonical Name"]);
        // The Log's User filter selects the canonical identity; every variant shows under it.
        let canonical = crate::LogQuery {
            authors: vec!["Canonical Name <canonical@example.com>".into()],
            authors_exact: true,
            ..Default::default()
        };
        let commits = repo.log(&canonical).unwrap();
        assert_eq!(commits.iter().map(|c| c.author.as_str()).collect::<Vec<_>>(), ["Canonical Name"]);
        assert_eq!(commits[0].email, "canonical@example.com");
        // Commits without a matching rule keep the raw name and email.
        let all = repo.log(&crate::LogQuery::default()).unwrap();
        let other = all.iter().find(|c| c.author == "Other Name").expect("the unmapped author stays raw");
        assert_eq!(other.email, "other@example.com");
        // The User filter lists the canonical identity once, without the variant duplicate,
        // newest first.
        assert_eq!(
            repo.log_users().unwrap(),
            ["Other Name <other@example.com>", "Canonical Name <canonical@example.com>"]
        );
        // A filter run before the edit finds nothing under the name the edit introduces.
        let renamed = crate::LogQuery { authors: vec!["renamed".into()], summary_only: true, ..Default::default() };
        assert!(repo.log(&renamed).unwrap().is_empty());
        // Editing `.mailmap` takes effect on the next Log refresh, with no restart.
        std::fs::write(
            dir.join(".mailmap"),
            "Renamed Canonical <canonical@example.com> Variant Name <variant@example.com>\n",
        )
        .unwrap();
        // The same filter matches the new name, not the view cached under the old mapping.
        let commits = repo.log(&renamed).unwrap();
        assert_eq!(commits.iter().map(|c| c.author.as_str()).collect::<Vec<_>>(), ["Renamed Canonical"]);
        let commits = repo.log(&canonical).unwrap();
        assert_eq!(commits.iter().map(|c| c.author.as_str()).collect::<Vec<_>>(), ["Renamed Canonical"]);
    }

    /// A repeatable history: merges, several roots, branches and remote branches that share
    /// commits, and names of equal rank. `next(n)` picks below `n`.
    fn random_history(dir: &Path, commits: usize, branches: usize, next: &mut impl FnMut(usize) -> usize) {
        use std::io::Write;
        git(dir, &["init", "-q"]);
        let mut stream = String::new();
        for i in 1..=commits {
            let author = next(3);
            let message = format!("commit {i} topic{}", next(4));
            // Equal and reversed commit times too.
            let time = 1_700_000_000 + (i / 3) * 60 - next(120);
            stream += &format!("commit refs/heads/tmp\nmark :{i}\n");
            stream += &format!("author A{author} <a{author}@example.com> {time} +0000\n");
            stream += &format!("committer T <t@example.com> {time} +0000\ndata {}\n{message}\n", message.len());
            if i == 1 || next(40) == 0 {
                stream += "\n";
            } else {
                let near = |n: usize| i - 1 - n.min(i - 2);
                let first = near(next(6));
                stream += &format!("from :{first}\n");
                let mut merged = vec![first];
                while next(4) == 0 && merged.len() < 4 {
                    let other = near(next(30));
                    if !merged.contains(&other) {
                        stream += &format!("merge :{other}\n");
                        merged.push(other);
                    }
                }
                stream += "\n";
            }
            // Without this, fast-import would continue `tmp` where no parent is named.
            stream += "reset refs/heads/tmp\n\n";
        }
        for b in 0..branches {
            let name = match b {
                0 => "refs/heads/main".to_owned(),
                1 => "refs/remotes/origin/main".to_owned(),
                2 => "refs/heads/master".to_owned(),
                3 => "refs/remotes/origin/develop".to_owned(),
                _ if b % 2 == 0 => format!("refs/heads/b{}", next(1000)),
                _ => format!("refs/remotes/r{}/b{}", next(3), next(1000)),
            };
            stream += &format!("reset {name}\nfrom :{}\n\n", 1 + next(commits));
        }
        let mut import = Command::new("git")
            .current_dir(dir)
            .args(["fast-import", "--quiet", "--force"])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        import.stdin.take().unwrap().write_all(stream.as_bytes()).unwrap();
        assert!(import.wait().unwrap().success());
        git(dir, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"]);
    }

    /// The colour of every commit as git tells it: the first branch in order whose
    /// `git rev-list --first-parent` lists the commit.
    fn colours_by_git(dir: &Path) -> HashMap<String, String> {
        let refs = git(dir, &["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]);
        let mut branches: Vec<_> = refs
            .lines()
            .map(|full| {
                let remote = full.starts_with("refs/remotes/");
                let name = full.splitn(3, '/').nth(2).unwrap();
                (colour_rank(name, remote), name, full)
            })
            .collect();
        branches.sort_unstable();
        let mut colours = HashMap::new();
        for (_, name, full) in branches {
            for id in git(dir, &["rev-list", "--first-parent", full, "--"]).lines() {
                colours.entry(id.to_owned()).or_insert_with(|| name.to_owned());
            }
        }
        colours
    }

    #[test]
    fn graph_colours_match_git_on_random_histories() {
        let mut seed = 1u32;
        let mut next = |n: usize| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as usize % n
        };
        for (commits, branches) in [(12, 4), (150, 8), (200, 40), (400, 300)] {
            let tmp = tempfile::tempdir().unwrap();
            let full = tmp.path().join("full");
            std::fs::create_dir(&full).unwrap();
            random_history(&full, commits, branches, &mut next);
            git(
                tmp.path(),
                &["clone", "-q", "--no-single-branch", "--depth=5", "--no-local", full.to_str().unwrap(), "shallow"],
            );
            for dir in [full, tmp.path().join("shallow")] {
                let expected = colours_by_git(&dir);
                let repo = crate::Repo::discover(&dir).unwrap().unwrap();
                let check = |query: crate::LogQuery| {
                    let rows = repo.log(&query).unwrap();
                    for row in &rows {
                        let colour: Vec<_> = expected.get(&row.id).cloned().into_iter().collect();
                        assert_eq!(row.containing_branches, colour, "{} in {} {query:?}", row.id, dir.display());
                    }
                    rows.len()
                };
                let log = crate::LogQuery { summary_only: true, ..Default::default() };
                let all = check(log.clone());
                assert!(all >= commits.min(20) / 4, "{all} rows");
                check(crate::LogQuery { order: crate::LogOrder::Date, ..Default::default() });
                // Paging: pages that start and end inside and across 64 rows.
                let paged: usize = (0..all)
                    .step_by(70)
                    .map(|skip| check(crate::LogQuery { skip: skip as u32, limit: 70, ..log.clone() }))
                    .sum();
                assert_eq!(paged, all);
                check(crate::LogQuery { text: Some("topic1".into()), ..log.clone() });
                check(crate::LogQuery { authors: vec!["A1".into()], ..log.clone() });
                check(crate::LogQuery { branches: vec!["main".into()], first_parent: true, ..log.clone() });
                check(crate::LogQuery { no_merges: true, ..log });
            }
        }
    }

    /// The cost must not grow with the rows shown: a page of a long history once walked all of it
    /// for every 64 rows.
    #[test]
    fn graph_colours_walk_each_commit_once() {
        let mut seed = 7u32;
        let mut next = |n: usize| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as usize % n
        };
        let tmp = tempfile::tempdir().unwrap();
        random_history(tmp.path(), 1000, 100, &mut next);
        let on_a_first_parent_line = colours_by_git(tmp.path()).len();
        let repo = crate::Repo::discover(tmp.path()).unwrap().unwrap();
        for limit in [1, 64, 65, 1000] {
            let query = crate::LogQuery { summary_only: true, limit, ..Default::default() };
            COLOUR_STEPS.set(0);
            repo.log(&query).unwrap();
            assert_eq!(COLOUR_STEPS.get(), on_a_first_parent_line, "{limit} rows");
        }
    }
}
