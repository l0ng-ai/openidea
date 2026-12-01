//! GitHub pull requests through the `gh` CLI. Authentication is gh's own
//! (`gh auth login`); the repository is resolved by gh from the project's remotes.
//!
//! Every function blocks; callers run them off the UI / command threads.

mod account;
mod model;
mod process;

pub use account::{GhAccountRepo, GhAccountRepos, account_repositories, parse_account_repos};
pub use model::*;

use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_vcs::Repo;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

/// API calls normally answer within a few seconds.
const QUICK: Duration = Duration::from_secs(60);

/// Locates the gh executable (GUI apps on macOS have a minimal `PATH`, and the IDE can
/// install or remove a managed copy in its tools directory at runtime).
pub fn gh_executable() -> Option<PathBuf> {
    ide_core::tool_path::find_gh_executable()
}

fn command(root: &Path, args: &[&str]) -> IdeResult<Command> {
    let exe =
        gh_executable().ok_or_else(|| IdeError::unavailable("gh executable not found; install the GitHub CLI"))?;
    let mut cmd = Command::new(exe);
    cmd.current_dir(root)
        .args(args)
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_PAGER", "cat")
        .env("NO_COLOR", "1")
        .env("CLICOLOR", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
    tracing::debug!(?args, "gh");
    Ok(cmd)
}

fn failure(stderr: &str, stdout: &str) -> IdeError {
    let msg = [stderr, stdout].iter().map(|s| s.trim()).find(|s| !s.is_empty()).unwrap_or("gh failed").to_owned();
    match classify_failure(&msg) {
        GhAvailability::NotLoggedIn { message } | GhAvailability::NotGitHub { message } => {
            IdeError::unavailable(message)
        }
        _ => {
            if msg.to_ascii_lowercase().contains("could not resolve to a pullrequest") || msg.contains("HTTP 404") {
                IdeError::not_found(msg)
            } else {
                IdeError::internal(msg)
            }
        }
    }
}

fn run(root: &Path, args: &[&str]) -> IdeResult<String> {
    let out = process::run(command(root, args)?, QUICK, None)?;
    if out.success { Ok(out.stdout) } else { Err(failure(&out.stderr, &out.stdout)) }
}

fn run_streaming(
    root: &Path,
    args: &[&str],
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<String> {
    let mut stdout = String::new();
    let (ok, stderr) = process::stream(command(root, args)?, cancel, &mut |stream, line| {
        if stream == process::Stream::Stdout {
            stdout.push_str(&line);
            stdout.push('\n');
        }
        if !line.trim().is_empty() {
            on_output(line);
        }
    })?;
    if ok { Ok(stdout) } else { Err(failure(&stderr.join("\n"), &stdout)) }
}

fn parse<T>(r: serde_json::Result<T>) -> IdeResult<T> {
    r.map_err(|e| IdeError::new(ide_core::error::ErrorKind::Protocol, format!("unexpected gh output: {e}")))
}

/// The repository of `root`, free to execute: the host runs the `gh_*` commands only in a
/// trusted project.
fn trusted_repo(root: &Path) -> IdeResult<Repo> {
    let repo = Repo::discover(root)?.ok_or_else(|| IdeError::invalid("not a git repository"))?;
    repo.set_execution_allowed(true);
    Ok(repo)
}

/// Whether gh is installed and signed in, and which GitHub repository `root` maps to.
pub fn availability(root: &Path) -> GhAvailability {
    if gh_executable().is_none() {
        return GhAvailability::NotInstalled;
    }
    let (repo, login) = std::thread::scope(|s| {
        let repo = s.spawn(|| {
            let cmd = command(root, &["repo", "view", "--json", REPO_FIELDS])?;
            process::run(cmd, QUICK, None)
        });
        let login = s.spawn(|| run(root, &["api", "user", "--jq", ".login"]));
        (repo.join(), login.join())
    });
    let login = login.ok().and_then(Result::ok).map(|l| l.trim().to_owned()).filter(|l| !l.is_empty());
    match repo {
        Ok(Ok(out)) if out.success => match parse_repo(&out.stdout) {
            Ok(repo) => {
                // The login above is github.com's; an Enterprise repository has its own.
                let login = match url_host(&repo.url).filter(|h| !h.eq_ignore_ascii_case("github.com")) {
                    Some(host) => run(root, &["api", "--hostname", host, "user", "--jq", ".login"])
                        .ok()
                        .map(|l| l.trim().to_owned())
                        .filter(|l| !l.is_empty()),
                    None => login,
                };
                GhAvailability::Ready { repo, login }
            }
            Err(e) => GhAvailability::Error { message: format!("unexpected gh output: {e}") },
        },
        Ok(Ok(out)) => classify_failure(if out.stderr.trim().is_empty() { &out.stdout } else { &out.stderr }),
        Ok(Err(e)) => GhAvailability::Error { message: e.message },
        Err(_) => GhAvailability::Error { message: "gh check panicked".into() },
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PrStateFilter {
    Open,
    Closed,
    Merged,
    All,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PrListQuery {
    pub state: PrStateFilter,
    pub author_me: bool,
    pub review_requested: bool,
    pub assignee_me: bool,
    /// Free text / GitHub search qualifiers.
    pub search: String,
    pub limit: u32,
}

/// `gh pr list` arguments for `q`.
pub fn list_args(q: &PrListQuery) -> Vec<String> {
    let mut args: Vec<String> = ["pr", "list", "--json", LIST_FIELDS].iter().map(|s| s.to_string()).collect();
    args.push("--limit".into());
    args.push(q.limit.clamp(1, 500).to_string());
    args.push("--state".into());
    args.push(
        match q.state {
            PrStateFilter::Open => "open",
            PrStateFilter::Closed => "closed",
            PrStateFilter::Merged => "merged",
            PrStateFilter::All => "all",
        }
        .into(),
    );
    if q.author_me {
        args.push("--author".into());
        args.push("@me".into());
    }
    if q.assignee_me {
        args.push("--assignee".into());
        args.push("@me".into());
    }
    let mut search: Vec<&str> = Vec::new();
    if q.review_requested {
        search.push("review-requested:@me");
    }
    if !q.search.trim().is_empty() {
        search.push(q.search.trim());
    }
    if !search.is_empty() {
        args.push("--search".into());
        args.push(search.join(" "));
    }
    args
}

pub fn list(root: &Path, q: &PrListQuery) -> IdeResult<Vec<PullRequestSummary>> {
    let args = list_args(q);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    parse(parse_list(&run(root, &refs)?))
}

pub fn view(root: &Path, number: u32) -> IdeResult<PullRequestDetails> {
    let n = number.to_string();
    parse(parse_view(&run(root, &["pr", "view", &n, "--json", VIEW_FIELDS])?))
}

/// Inline review comments of a pull request (every page).
pub fn review_comments(root: &Path, number: u32) -> IdeResult<Vec<PrReviewComment>> {
    let path = format!("repos/{{owner}}/{{repo}}/pulls/{number}/comments?per_page=100");
    parse(parse_review_comments(&run(root, &["api", "--paginate", &path])?))
}

/// `gh pr checkout <n>`: creates / updates a local branch for the pull request and switches to it.
pub fn checkout(root: &Path, number: u32, cancel: &CancellationToken, on_output: &dyn Fn(String)) -> IdeResult<()> {
    let n = number.to_string();
    run_streaming(root, &["pr", "checkout", &n], cancel, on_output).map(drop)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CreatePullRequest {
    pub title: String,
    pub body: String,
    pub base: String,
    pub draft: bool,
    /// Push the current branch (setting its upstream) before creating.
    pub push: bool,
}

/// Creates a pull request from the current branch; returns its URL.
pub fn create(
    root: &Path,
    req: &CreatePullRequest,
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<String> {
    if req.title.trim().is_empty() {
        return Err(IdeError::invalid("the title must not be empty"));
    }
    if req.base.trim().is_empty() || req.base.starts_with('-') {
        return Err(IdeError::invalid("choose a base branch"));
    }
    if req.push {
        let repo = trusted_repo(root)?;
        repo.push(false, true, cancel, on_output)?;
    }
    let mut args = vec!["pr", "create", "--title", req.title.trim(), "--body", &req.body, "--base", req.base.trim()];
    if req.draft {
        args.push("--draft");
    }
    let out = run_streaming(root, &args, cancel, on_output)?;
    Ok(out.lines().map(str::trim).rfind(|l| l.starts_with("http")).unwrap_or_default().to_owned())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReviewEvent {
    Approve,
    RequestChanges,
    Comment,
}

/// Submits a review (`gh pr review`). Request changes and comment need a body.
pub fn submit_review(root: &Path, number: u32, event: ReviewEvent, body: &str) -> IdeResult<()> {
    if !matches!(event, ReviewEvent::Approve) && body.trim().is_empty() {
        return Err(IdeError::invalid("write a review comment first"));
    }
    let n = number.to_string();
    let flag = match event {
        ReviewEvent::Approve => "--approve",
        ReviewEvent::RequestChanges => "--request-changes",
        ReviewEvent::Comment => "--comment",
    };
    let mut args = vec!["pr", "review", &n, flag];
    if !body.trim().is_empty() {
        args.push("--body");
        args.push(body);
    }
    run(root, &args).map(drop)
}

/// Adds a conversation comment.
pub fn add_comment(root: &Path, number: u32, body: &str) -> IdeResult<()> {
    if body.trim().is_empty() {
        return Err(IdeError::invalid("the comment is empty"));
    }
    let n = number.to_string();
    run(root, &["pr", "comment", &n, "--body", body]).map(drop)
}

/// A GitHub API call through `gh api`: GraphQL (`endpoint` `graphql`, `body`
/// `{"query", "variables"}`) or REST (`repos/{owner}/{repo}/…`, gh fills in the
/// placeholders from the project's remote).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GhApiRequest {
    /// `GET`, `POST`, `PATCH`, `PUT`, `DELETE`.
    pub method: String,
    pub endpoint: String,
    /// JSON request body, sent on stdin.
    pub body: Option<String>,
    /// Follow REST `Link` pages; the result is the array of all pages (`--slurp`).
    pub paginate: bool,
    /// The repository's GitHub host (`ghe.example.com`); none: gh's default host. `gh api`
    /// doesn't take the host from the remote as `gh pr` does.
    #[serde(default)]
    pub host: Option<String>,
}

const METHODS: &[&str] = &["GET", "POST", "PATCH", "PUT", "DELETE"];

/// `gh api` arguments for `req`.
pub fn api_args(req: &GhApiRequest) -> IdeResult<Vec<String>> {
    let method = req.method.to_ascii_uppercase();
    if !METHODS.contains(&method.as_str()) {
        return Err(IdeError::invalid(format!("unsupported HTTP method {}", req.method)));
    }
    let endpoint = req.endpoint.trim();
    if endpoint.is_empty() || endpoint.starts_with('-') || endpoint.contains("://") {
        return Err(IdeError::invalid(format!("not a GitHub API endpoint: {endpoint}")));
    }
    let mut args: Vec<String> = vec!["api".into(), "--method".into(), method, endpoint.into()];
    if let Some(host) = req.host.as_deref().map(str::trim).filter(|h| !h.is_empty()) {
        if !is_host(host) {
            return Err(IdeError::invalid(format!("not a GitHub host: {host}")));
        }
        args.push("--hostname".into());
        args.push(host.into());
    }
    if req.body.is_some() {
        args.push("--input".into());
        args.push("-".into());
    }
    if req.paginate {
        args.push("--paginate".into());
        args.push("--slurp".into());
    }
    Ok(args)
}

/// `host` or `host:port`, as gh's `--hostname` takes it.
fn is_host(host: &str) -> bool {
    let (name, port) = host.split_once(':').unwrap_or((host, "1"));
    !name.is_empty()
        && !name.starts_with(['-', '.'])
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
        && !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
}

/// The host of a repository URL from gh (`https://ghe.example.com/o/r` → `ghe.example.com`).
pub fn url_host(url: &str) -> Option<&str> {
    let rest = url.split_once("://")?.1;
    let host = rest.split('/').next()?;
    let host = host.rsplit_once('@').map_or(host, |(_, h)| h);
    is_host(host).then_some(host)
}

/// Runs `req`; returns the response body (JSON text, empty for `204 No Content`).
pub fn api(root: &Path, req: &GhApiRequest) -> IdeResult<String> {
    let mut args = api_args(req)?;
    let run = |args: &[String]| {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        process::run_with_input(command(root, &refs)?, req.body.as_deref(), QUICK, None)
    };
    let mut out = run(&args)?;
    // Recent gh refuses plain-text bodies with terminal escape sequences (coloured Actions job
    // logs) unless allowed; older gh lacks the flag. Only a GET is safe to send twice.
    if !out.success && req.method.eq_ignore_ascii_case("GET") && refused_escape_sequences(&out.stderr) {
        args.insert(1, "--allow-escape-sequences".into());
        out = run(&args)?;
    }
    if out.success { Ok(out.stdout) } else { Err(failure(&out.stderr, &out.stdout)) }
}

fn refused_escape_sequences(stderr: &str) -> bool {
    stderr.contains("--allow-escape-sequences")
}

/// Revisions to diff a pull request's files with, present in the local repository.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PrDiffRevisions {
    /// Merge base of base and head (what GitHub's "Files changed" compares with).
    pub base: String,
    pub head: String,
    /// Changed files with rename information.
    pub files: Vec<ide_vcs::ChangedFile>,
    /// Worktree root the file paths are relative to.
    pub root: ide_core::IpcPath,
}

/// Makes sure the pull request's head and base commits are available locally
/// (fetching `refs/pull/<n>/head` and the base branch from the matching remote),
/// then returns the revisions to compare.
#[allow(clippy::too_many_arguments)]
pub fn prepare_diff(
    root: &Path,
    number: u32,
    head_oid: &str,
    base_oid: &str,
    base_ref: &str,
    name_with_owner: &str,
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<PrDiffRevisions> {
    let repo = trusted_repo(root)?;
    if !repo.has_commit(head_oid) || !repo.has_commit(base_oid) {
        let remotes = repo.remotes()?;
        let remote = remote_for(&remotes, name_with_owner)
            .or_else(|| remotes.iter().find(|r| r.name == "origin"))
            .or(remotes.first())
            .ok_or_else(|| IdeError::invalid("the repository has no remotes"))?;
        let mut refspecs = vec![format!("refs/pull/{number}/head")];
        if !base_ref.is_empty() {
            refspecs.push(format!("refs/heads/{base_ref}"));
        }
        repo.fetch_refspecs(&remote.name, &refspecs, cancel, on_output)?;
        if !repo.has_commit(head_oid) {
            return Err(IdeError::not_found(format!("commit {head_oid} of #{number} could not be fetched")));
        }
    }
    let base = if repo.has_commit(base_oid) {
        repo.merge_base(base_oid, head_oid)?.unwrap_or_else(|| base_oid.to_owned())
    } else {
        format!("{head_oid}~1")
    };
    let files = repo.diff_files(&base, head_oid)?;
    Ok(PrDiffRevisions { base, head: head_oid.to_owned(), files, root: ide_core::IpcPath(repo.root().to_path_buf()) })
}

#[cfg(test)]
mod tests {
    #[test]
    fn recognises_gh_refusing_escape_sequences() {
        // gh 2.104's message for a coloured Actions job log.
        assert!(super::refused_escape_sequences(
            "the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway\n"
        ));
        assert!(!super::refused_escape_sequences("gh: Not Found (HTTP 404)"));
    }

    #[test]
    fn gh_executable_picks_up_newly_installed_binary_without_restart() {
        let dir = std::env::temp_dir().join(format!("openidea-gh-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let search = std::env::join_paths([&dir]).unwrap();
        assert_eq!(ide_core::tool_path::find_gh_in(None, &search, &[]), None);

        let gh = dir.join(if cfg!(windows) { "gh.exe" } else { "gh" });
        std::fs::write(&gh, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(ide_core::tool_path::find_gh_in(None, &search, &[]), Some(gh.clone()));

        let explicit = dir.join(if cfg!(windows) { "custom-gh.exe" } else { "custom-gh" });
        std::fs::write(&explicit, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&explicit, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(ide_core::tool_path::find_gh_in(Some(&explicit), &search, &[]), Some(explicit));

        std::fs::remove_file(&gh).unwrap();
        assert_eq!(ide_core::tool_path::find_gh_in(None, &search, &[]), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
