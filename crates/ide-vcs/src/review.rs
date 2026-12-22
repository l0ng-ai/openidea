//! Pinned, repository-scoped comparisons and first-parent history for Review Changes.
use crate::{ChangedFile, Repo, Repos, cli, compare, is_full_commit_id, ops, repo::gx};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::Path;

mod details;
pub use details::ReviewFileDetail;

const PAGE_SIZE: u32 = 300;

/// A range compares the first parent of its oldest commit to the newest
/// commit, or to the working tree when it includes Uncommitted.
#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BranchReviewTarget {
    All { base: Option<String> },
    Uncommitted,
    Range { oldest: String, newest: Option<String> },
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReviewDetail {
    Count,
    Files,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReviewReason {
    Unborn,
    Detached,
    OnBase,
    MissingBase,
    NoCommonAncestor,
}

/// A missing left side is the empty tree. A missing right side is the worktree.
#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewEndpoints {
    pub from: Option<String>,
    pub to: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSummary {
    pub head: Option<String>,
    pub branch: Option<String>,
    pub base: Option<String>,
    pub merge_base: Option<String>,
    pub reason: Option<ReviewReason>,
    pub endpoints: ReviewEndpoints,
    pub total: u32,
    pub files: Option<Vec<ChangedFile>>,
}

fn base_branch(repo: &gix::Repository, saved: Option<&str>, branch: &str) -> Option<(String, String, bool)> {
    let resolve = |name: &str| {
        let mut reference = repo.try_find_reference(name).ok()??;
        let target = reference.target();
        let name = target.try_name().unwrap_or_else(|| reference.name());
        let short = crate::repo::to_string(name.shorten());
        let on_base = if name.as_bstr().starts_with(b"refs/remotes/") {
            short.split_once('/').is_some_and(|(_, local)| local == branch)
        } else {
            short == branch
        };
        let id = reference.peel_to_id().ok()?;
        repo.find_commit(id.detach()).ok()?;
        Some((short, id.to_string(), on_base))
    };
    if let Some(saved) = saved {
        for prefix in ["refs/heads/", "refs/remotes/"] {
            let name = format!("{prefix}{saved}");
            if crate::is_valid_reference_name(&name)
                && let Some(base) = resolve(&name)
            {
                return Some(base);
            }
        }
    }
    ["refs/remotes/upstream/HEAD", "refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"]
        .into_iter()
        .find_map(resolve)
}

impl ReviewSummary {
    fn choose_base(
        &mut self,
        repo: &Repo,
        git: &gix::Repository,
        saved: Option<&str>,
        cancel: &CancellationToken,
    ) -> IdeResult<()> {
        let Some(head) = self.head.as_deref() else {
            self.reason = Some(ReviewReason::Unborn);
            return Ok(());
        };
        let Some(branch) = self.branch.as_deref() else {
            self.reason = Some(ReviewReason::Detached);
            return Ok(());
        };
        let Some((name, tip, on_base)) = base_branch(git, saved, branch) else {
            self.reason = Some(ReviewReason::MissingBase);
            return Ok(());
        };
        self.base = Some(name);
        if on_base {
            self.reason = Some(ReviewReason::OnBase);
            return Ok(());
        }
        let args = ["merge-base", head, &tip];
        let out = cli::run_cancellable_raw(repo.root(), &args, cancel)?;
        match out.code {
            Some(0) => {
                let base = out.stdout_str().trim().to_owned();
                check_id(&base)?;
                self.endpoints.from = Some(base.clone());
                self.merge_base = Some(base);
            }
            Some(1) => self.reason = Some(ReviewReason::NoCommonAncestor),
            _ => return Err(cli::failure(&args, &out.stderr, &out.stdout, out.code)),
        }
        Ok(())
    }
}

/// A first-parent walk. For parent N of a merge, exclude the preceding parents
/// as well as everything already excluded by the enclosing walk.
#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRange {
    pub tip: String,
    pub exclude: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCommit {
    pub id: String,
    pub parents: Vec<String>,
    pub subject: String,
}

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPage {
    pub total: u32,
    pub commits: Vec<ReviewCommit>,
}

fn check_id(id: &str) -> IdeResult<()> {
    if is_full_commit_id(id) { Ok(()) } else { Err(IdeError::invalid("expected a full Git commit ID")) }
}

impl Repos {
    /// Resolve the requested comparison and count its net changes before computing any line statistics.
    pub fn review_summary(
        &self,
        root: &Path,
        target: &BranchReviewTarget,
        detail: ReviewDetail,
        cancel: &CancellationToken,
    ) -> IdeResult<ReviewSummary> {
        let repo = self.review_repo(root, cancel)?;
        let _scope = repo.read_only_scope();
        let git = repo.gix()?;
        let (branch, head) = crate::refs::head(&git)?;
        let endpoints = ReviewEndpoints { from: head.clone(), to: None };
        let mut result = ReviewSummary {
            branch,
            head,
            base: None,
            merge_base: None,
            reason: None,
            endpoints,
            total: 0,
            files: None,
        };
        match target {
            BranchReviewTarget::All { base } => result.choose_base(repo, &git, base.as_deref(), cancel)?,
            BranchReviewTarget::Uncommitted => {}
            BranchReviewTarget::Range { oldest, newest } => {
                check_id(oldest)?;
                if let Some(id) = newest {
                    check_id(id)?;
                }
                let commit = git.find_commit(gix::ObjectId::from_hex(oldest.as_bytes()).map_err(gx)?).map_err(gx)?;
                result.endpoints.from = commit.parent_ids().next().map(|id| id.to_string());
                result.endpoints.to.clone_from(newest);
            }
        }
        let empty = git.object_hash().empty_tree().to_string();
        let from = result.endpoints.from.as_deref().unwrap_or(&empty);
        let contains = |path: &str| self.owns(repo, path);
        let files = if let Some(to) = &result.endpoints.to {
            ops::revision_changes(repo, from, to, cancel)?
                .into_iter()
                .filter_map(|file| compare::selected(file, contains))
                .collect()
        } else {
            compare::WorktreeDiff::new(repo, from, cancel)?.files(contains, None)?
        };
        result.total = files.len() as u32;
        if matches!(detail, ReviewDetail::Files) {
            result.files = Some(files);
        }
        Ok(result)
    }

    fn review_repo(&self, root: &Path, cancel: &CancellationToken) -> IdeResult<&Repo> {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let repo = self.at_root(root).ok_or_else(|| IdeError::invalid("unknown Git root"))?;
        repo.check_valid()?;
        Ok(repo)
    }

    /// Returns at most 300 commits starting at the oldest-first offset, without
    /// collecting the whole history or opening the log index.
    pub fn review_commits(
        &self,
        root: &Path,
        range: &ReviewRange,
        offset: u32,
        cancel: &CancellationToken,
    ) -> IdeResult<ReviewPage> {
        let repo = self.review_repo(root, cancel)?;
        let _scope = repo.read_only_scope();
        check_id(&range.tip)?;
        if range.exclude.len() > 256 {
            return Err(IdeError::invalid("too many excluded review parents"));
        }
        let mut walk = vec!["--first-parent", &range.tip, "--not"];
        for id in &range.exclude {
            check_id(id)?;
            walk.push(id);
        }
        walk.push("--");
        let count = cli::run_bounded(repo.root(), &[&["rev-list", "--count"][..], &walk].concat(), cancel, 4096)?;
        let total: u32 =
            count.stdout_str().trim().parse().map_err(|_| IdeError::invalid("invalid Git commit count"))?;
        let remaining = total.saturating_sub(offset);
        let len = remaining.min(PAGE_SIZE);
        if len == 0 {
            return Ok(ReviewPage { total, commits: vec![] });
        }
        // Git applies --skip and --max-count before reversing. Reverse only this page.
        let skip = format!("--skip={}", remaining - len);
        let limit = format!("--max-count={len}");
        let options = ["log", "--no-show-signature", "--no-notes", "--format=%H%x00%P%x00%s", "-z", &skip, &limit];
        let args = [&cli::UTF8_LOG_OUTPUT[..], &options, &walk].concat();
        let output = cli::run_bounded(repo.root(), &args, cancel, 4 << 20)?;
        let text = output.stdout_str();
        let mut fields = text.split_terminator('\0');
        let mut commits = Vec::with_capacity(len as usize);
        while let (Some(id), Some(parents), Some(subject)) = (fields.next(), fields.next(), fields.next()) {
            commits.push(ReviewCommit {
                id: id.to_owned(),
                parents: parents.split_whitespace().map(str::to_owned).collect(),
                subject: subject.to_owned(),
            });
        }
        commits.reverse();
        Ok(ReviewPage { total, commits })
    }
}
