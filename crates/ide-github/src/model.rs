//! IPC types for pull requests and their parsers from `gh … --json` output.

use serde::{Deserialize, Serialize};
use specta::Type;

/// Whether pull requests can be shown for the project, and why not.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GhAvailability {
    Ready {
        repo: GhRepo,
        /// The signed-in user.
        login: Option<String>,
    },
    /// No `gh` executable was found.
    NotInstalled,
    /// `gh auth login` has not been run (or the token expired).
    NotLoggedIn {
        message: String,
    },
    /// The project has no GitHub remote (or is not a git repository).
    NotGitHub {
        message: String,
    },
    Error {
        message: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GhRepo {
    /// `owner/name`.
    pub name_with_owner: String,
    pub url: String,
    pub default_branch: Option<String>,
    /// Merge methods the repository allows (all of them when gh does not say).
    pub merge_commit_allowed: bool,
    pub squash_merge_allowed: bool,
    pub rebase_merge_allowed: bool,
    /// The signed-in user's permission: `ADMIN`, `MAINTAIN`, `WRITE`, `TRIAGE`, `READ`; empty when unknown.
    pub viewer_permission: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PrState {
    Open,
    Closed,
    Merged,
}

impl PrState {
    fn parse(s: &str) -> Self {
        match s.to_ascii_uppercase().as_str() {
            "MERGED" => Self::Merged,
            "CLOSED" => Self::Closed,
            _ => Self::Open,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PrLabel {
    pub name: String,
    /// Hex colour without `#`, as GitHub stores it.
    pub color: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestSummary {
    pub number: u32,
    pub title: String,
    pub author: String,
    pub state: PrState,
    pub is_draft: bool,
    pub head_ref: String,
    pub base_ref: String,
    pub created_at: String,
    pub updated_at: String,
    pub labels: Vec<PrLabel>,
    /// `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or `None`.
    pub review_decision: Option<String>,
    pub url: String,
    pub additions: u32,
    pub deletions: u32,
}

// ---- raw gh shapes ----

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawActor {
    login: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawLabel {
    name: String,
    color: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct RawSummary {
    number: u32,
    title: String,
    author: Option<RawActor>,
    state: String,
    is_draft: bool,
    head_ref_name: String,
    base_ref_name: String,
    created_at: String,
    updated_at: String,
    labels: Vec<RawLabel>,
    review_decision: Option<String>,
    url: String,
    additions: u32,
    deletions: u32,
}

impl RawSummary {
    fn into_summary(self) -> PullRequestSummary {
        PullRequestSummary {
            number: self.number,
            title: self.title,
            author: self.author.map(|a| a.login).unwrap_or_else(|| "ghost".into()),
            state: PrState::parse(&self.state),
            is_draft: self.is_draft,
            head_ref: self.head_ref_name,
            base_ref: self.base_ref_name,
            created_at: self.created_at,
            updated_at: self.updated_at,
            labels: self.labels.into_iter().map(|l| PrLabel { name: l.name, color: l.color }).collect(),
            review_decision: self.review_decision.filter(|d| !d.is_empty()),
            url: self.url,
            additions: self.additions,
            deletions: self.deletions,
        }
    }
}

/// Fields requested from `gh pr list`.
pub const LIST_FIELDS: &str = "number,title,author,state,isDraft,headRefName,baseRefName,createdAt,updatedAt,labels,reviewDecision,url,additions,deletions";

pub fn parse_list(json: &str) -> serde_json::Result<Vec<PullRequestSummary>> {
    let raw: Vec<RawSummary> = serde_json::from_str(json)?;
    Ok(raw.into_iter().map(RawSummary::into_summary).collect())
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct RawRepo {
    name_with_owner: String,
    url: String,
    default_branch_ref: Option<RawBranchRef>,
    merge_commit_allowed: Option<bool>,
    squash_merge_allowed: Option<bool>,
    rebase_merge_allowed: Option<bool>,
    viewer_permission: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawBranchRef {
    name: String,
}

/// Fields requested from `gh repo view`.
pub const REPO_FIELDS: &str =
    "nameWithOwner,url,defaultBranchRef,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed,viewerPermission";

/// `gh repo view --json` with [`REPO_FIELDS`].
pub fn parse_repo(json: &str) -> serde_json::Result<GhRepo> {
    let raw: RawRepo = serde_json::from_str(json)?;
    Ok(GhRepo {
        name_with_owner: raw.name_with_owner,
        url: raw.url,
        default_branch: raw.default_branch_ref.map(|b| b.name).filter(|n| !n.is_empty()),
        merge_commit_allowed: raw.merge_commit_allowed.unwrap_or(true),
        squash_merge_allowed: raw.squash_merge_allowed.unwrap_or(true),
        rebase_merge_allowed: raw.rebase_merge_allowed.unwrap_or(true),
        viewer_permission: raw.viewer_permission.unwrap_or_default(),
    })
}

/// What a failed gh command's message means for the Pull Requests view.
pub fn classify_failure(message: &str) -> GhAvailability {
    let lower = message.to_ascii_lowercase();
    let message = message.trim().to_owned();
    if lower.contains("gh auth login")
        || lower.contains("not logged in")
        || lower.contains("authentication required")
        || lower.contains("bad credentials")
        || lower.contains("http 401")
    {
        GhAvailability::NotLoggedIn { message }
    } else if lower.contains("none of the git remotes")
        || lower.contains("no git remotes")
        || lower.contains("not a git repository")
        || lower.contains("could not determine base repo")
        || lower.contains("unable to determine base repository")
    {
        GhAvailability::NotGitHub { message }
    } else {
        GhAvailability::Error { message }
    }
}

/// The remote whose URL points at `owner/name` (any GitHub URL form), if any.
pub fn remote_for<'a>(remotes: &'a [ide_vcs::Remote], name_with_owner: &str) -> Option<&'a ide_vcs::Remote> {
    let want = name_with_owner.to_ascii_lowercase();
    remotes.iter().find(|r| {
        let url = r.url.trim_end_matches('/').to_ascii_lowercase();
        let url = url.strip_suffix(".git").unwrap_or(&url);
        url.ends_with(&format!("/{want}")) || url.ends_with(&format!(":{want}"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_failures() {
        assert!(matches!(
            classify_failure("To get started with GitHub CLI, please run:  gh auth login"),
            GhAvailability::NotLoggedIn { .. }
        ));
        assert!(matches!(
            classify_failure("none of the git remotes configured for this repository point to a known GitHub host."),
            GhAvailability::NotGitHub { .. }
        ));
        assert!(matches!(classify_failure("HTTP 502: bad gateway"), GhAvailability::Error { .. }));
    }

    #[test]
    fn finds_remote_by_repo() {
        let remotes = vec![
            ide_vcs::Remote { name: "origin".into(), url: "git@github.com:me/App.git".into(), resolved_url: None },
            ide_vcs::Remote { name: "upstream".into(), url: "https://github.com/org/app/".into(), resolved_url: None },
        ];
        assert_eq!(remote_for(&remotes, "me/app").map(|r| r.name.as_str()), Some("origin"));
        assert_eq!(remote_for(&remotes, "org/app").map(|r| r.name.as_str()), Some("upstream"));
        assert_eq!(remote_for(&remotes, "x/app"), None);
    }
}
