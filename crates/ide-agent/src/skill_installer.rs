//! Native Agent Skill browser, previewer, static security scanner, and subtree installer (#5115).
//!
//! Accepts the same direct GitHub source forms `npx skills add` accepts (`owner/repo`,
//! `owner/repo@ref_or_skill`, `owner/repo#ref`, `owner/repo/subpath[@ref]`,
//! `https://github.com/owner/repo[/tree/<ref>[/<subpath>]]`, and pasted
//! `https://skills.sh/<owner>/<repo>[/<skill>]` links), resolves the repository tree
//! through [`ide_tools::Http`] without spawning `git` or `npx`, scans `SKILL.md` and
//! bundled files before writing to disk, and installs only the selected skill's subtree
//! into `~/.agents/skills/<name>` (User) or `<workspace>/.agents/skills/<name>` (Workspace).

use crate::McpScope;
use crate::frontmatter::unquote;
use base64::Engine as _;
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_tools::Http;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Maximum JSON response size for GitHub repository metadata (1 MiB).
const MAX_REPO_META_BYTES: u64 = 1 << 20;
/// Maximum JSON response size for recursive Git tree listing (8 MiB).
const MAX_TREE_JSON_BYTES: u64 = 8 << 20;
/// Maximum total unpacked size of one installed skill subtree (2 MiB).
pub const MAX_SKILL_SUBTREE_BYTES: u64 = 2 << 20;
/// Maximum single blob size inside a skill subtree (1 MiB).
const MAX_SINGLE_BLOB_BYTES: u64 = 1 << 20;
/// Maximum number of files inside one installed skill subtree.
const MAX_SKILL_FILES: usize = 256;

const SCRIPT_EXTENSIONS: &[&str] = &[
    "sh", "bash", "zsh", "fish", "py", "ps1", "bat", "cmd", "js", "mjs", "cjs", "ts", "mts", "cts", "rb", "pl", "exe",
    "dll", "so", "dylib", "wasm",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSkillCandidate {
    /// Target folder name (`<name>` under `.agents/skills/<name>`).
    pub folder_name: String,
    /// Repository-relative directory holding `SKILL.md` (`""` when at repository root).
    pub subpath: String,
    pub file_count: u32,
    pub total_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSkillBrowseResult {
    pub owner: String,
    pub repo: String,
    pub git_ref: String,
    pub tree_sha: String,
    pub truncated: bool,
    pub skills: Vec<RemoteSkillCandidate>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSkillFile {
    /// Path relative to the skill folder (e.g. `"SKILL.md"`, `"scripts/check.sh"`).
    pub path: String,
    pub size: u64,
    pub executable: bool,
    pub symlink: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SkillScanWarningKind {
    HiddenUnicode,
    OutOfRootSymlink,
    ExecutableScript,
    AllowedToolsShell,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SkillScanWarning {
    pub kind: SkillScanWarningKind,
    pub file: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSkillPreview {
    pub owner: String,
    pub repo: String,
    pub git_ref: String,
    pub tree_sha: String,
    pub subpath: String,
    pub skill_name: String,
    pub description: String,
    pub skill_markdown: String,
    pub files: Vec<RemoteSkillFile>,
    pub scan_warnings: Vec<SkillScanWarning>,
    pub already_installed_user: bool,
    pub already_installed_workspace: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InstallRemoteSkillRequest {
    pub owner: String,
    pub repo: String,
    pub git_ref: String,
    /// Root tree SHA returned by the preview. The install reads exactly this tree, so commits pushed
    /// to `git_ref` after the user reviewed the preview are never installed.
    pub tree_sha: String,
    pub subpath: String,
    pub scope: McpScope,
    /// Must be `true` when the static security scan produces any warnings.
    #[serde(default)]
    pub confirm_warnings: bool,
    /// Must be `true` to replace an existing folder of the same name in `scope`.
    #[serde(default)]
    pub overwrite: bool,
}

/// Parsed user source input (`owner/repo[/subpath][@ref]`, GitHub URL, or `skills.sh` URL).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedSource {
    pub owner: String,
    pub repo: String,
    /// Explicit `#ref`, `/tree/<ref>`, or `subpath@ref`.
    pub explicit_ref: Option<String>,
    /// `@suffix` on bare `owner/repo@suffix`, which may be either a Git ref or a skill name.
    pub ref_or_skill: Option<String>,
    /// Explicit repository subpath filter (normalized forward-slash relative path, no `SKILL.md` leaf).
    pub subpath: Option<String>,
    /// Explicit skill folder name filter (e.g. from `https://skills.sh/owner/repo/skill`).
    pub skill_filter: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct GitTree {
    pub sha: String,
    #[serde(default)]
    pub truncated: bool,
    pub tree: Vec<GitTreeEntry>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct GitTreeEntry {
    pub path: String,
    pub mode: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub sha: String,
    #[serde(default)]
    pub size: Option<u64>,
}

#[derive(Clone, Copy, Debug)]
pub struct RepoRef<'a> {
    pub owner: &'a str,
    pub repo: &'a str,
    pub git_ref: &'a str,
}

pub trait SkillSourceFetcher: Send + Sync {
    fn default_branch(&self, owner: &str, repo: &str, cancel: &CancellationToken) -> IdeResult<String>;
    fn git_commit_sha(&self, target: RepoRef<'_>, cancel: &CancellationToken) -> IdeResult<String>;
    /// The root tree SHA recorded in commit `commit_sha`.
    fn git_commit_tree_sha(
        &self,
        owner: &str,
        repo: &str,
        commit_sha: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<String>;
    fn git_tree(&self, target: RepoRef<'_>, cancel: &CancellationToken) -> IdeResult<GitTree>;
    fn read_blob(
        &self,
        target: RepoRef<'_>,
        repo_path: &str,
        blob_sha: &str,
        max_bytes: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<u8>>;
}

pub struct GitHubHttpFetcher {
    json_http: Http,
    unauth_json_http: Http,
    raw_http: Http,
}

impl GitHubHttpFetcher {
    pub fn new(search_path: &std::ffi::OsStr) -> IdeResult<Self> {
        let json_http = Http::new(search_path)?.https_only().accept("application/vnd.github+json");
        let unauth_json_http =
            Http::new(search_path)?.https_only().without_github_auth().accept("application/vnd.github+json");
        let raw_http = Http::new(search_path)?.https_only().without_github_auth();
        Ok(Self { json_http, unauth_json_http, raw_http })
    }

    /// Retries unauthenticated when an expired ambient `GITHUB_TOKEN` / `gh` login returns HTTP 401 on a public repo.
    fn get_github_json(&self, url: &str, max_bytes: u64, cancel: &CancellationToken) -> IdeResult<String> {
        match self.json_http.get_text_limited(url, Some(max_bytes), cancel) {
            Ok(body) => Ok(body),
            Err(err) if !cancel.is_cancelled() && err.message.contains("401") => {
                self.unauth_json_http.get_text_limited(url, Some(max_bytes), cancel)
            }
            Err(err) => Err(err),
        }
    }
}

#[derive(Deserialize)]
struct RepoMeta {
    default_branch: String,
}

#[derive(Deserialize)]
struct BlobResponse {
    #[serde(default)]
    encoding: String,
    #[serde(default)]
    content: String,
}

impl SkillSourceFetcher for GitHubHttpFetcher {
    fn default_branch(&self, owner: &str, repo: &str, cancel: &CancellationToken) -> IdeResult<String> {
        validate_repo_coord(owner, "owner")?;
        validate_repo_coord(repo, "repository")?;
        let url = format!("https://api.github.com/repos/{owner}/{repo}");
        let body = self.get_github_json(&url, MAX_REPO_META_BYTES, cancel)?;
        let meta: RepoMeta = serde_json::from_str(&body)
            .map_err(|e| IdeError::new(ErrorKind::Protocol, format!("{owner}/{repo}: invalid GitHub metadata: {e}")))?;
        validate_git_ref(&meta.default_branch)?;
        Ok(meta.default_branch)
    }

    fn git_tree(&self, target: RepoRef<'_>, cancel: &CancellationToken) -> IdeResult<GitTree> {
        let RepoRef { owner, repo, git_ref } = target;
        validate_repo_coord(owner, "owner")?;
        validate_repo_coord(repo, "repository")?;
        validate_git_ref(git_ref)?;
        let encoded_ref = encode_url_segment(git_ref);
        let url = format!("https://api.github.com/repos/{owner}/{repo}/git/trees/{encoded_ref}?recursive=1");
        let body = self.get_github_json(&url, MAX_TREE_JSON_BYTES, cancel)?;
        serde_json::from_str(&body)
            .map_err(|e| IdeError::new(ErrorKind::Protocol, format!("{owner}/{repo}@{git_ref}: invalid Git tree: {e}")))
    }

    fn git_commit_sha(&self, target: RepoRef<'_>, cancel: &CancellationToken) -> IdeResult<String> {
        #[derive(Deserialize)]
        struct CommitMeta {
            sha: String,
        }

        let RepoRef { owner, repo, git_ref } = target;
        validate_repo_coord(owner, "owner")?;
        validate_repo_coord(repo, "repository")?;
        validate_git_ref(git_ref)?;
        let encoded_ref = encode_url_segment(git_ref);
        let url = format!("https://api.github.com/repos/{owner}/{repo}/commits/{encoded_ref}");
        let body = self.get_github_json(&url, MAX_REPO_META_BYTES, cancel)?;
        let meta: CommitMeta = serde_json::from_str(&body).map_err(|e| {
            IdeError::new(ErrorKind::Protocol, format!("{owner}/{repo}@{git_ref}: invalid GitHub commit: {e}"))
        })?;
        if !is_git_object_id(&meta.sha) {
            return Err(IdeError::new(
                ErrorKind::Protocol,
                format!("{owner}/{repo}@{git_ref}: invalid GitHub commit SHA"),
            ));
        }
        Ok(meta.sha)
    }

    fn git_commit_tree_sha(
        &self,
        owner: &str,
        repo: &str,
        commit_sha: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<String> {
        #[derive(Deserialize)]
        struct TreeRef {
            sha: String,
        }
        #[derive(Deserialize)]
        struct GitCommit {
            tree: TreeRef,
        }

        validate_repo_coord(owner, "owner")?;
        validate_repo_coord(repo, "repository")?;
        if !is_git_object_id(commit_sha) {
            return Err(IdeError::invalid("Invalid commit SHA"));
        }
        let url = format!("https://api.github.com/repos/{owner}/{repo}/git/commits/{commit_sha}");
        let body = self.get_github_json(&url, MAX_REPO_META_BYTES, cancel)?;
        let commit: GitCommit = serde_json::from_str(&body).map_err(|e| {
            IdeError::new(ErrorKind::Protocol, format!("{owner}/{repo}@{commit_sha}: invalid Git commit: {e}"))
        })?;
        if !is_git_object_id(&commit.tree.sha) {
            return Err(IdeError::new(ErrorKind::Protocol, format!("{owner}/{repo}@{commit_sha}: invalid tree SHA")));
        }
        Ok(commit.tree.sha)
    }

    fn read_blob(
        &self,
        target: RepoRef<'_>,
        repo_path: &str,
        blob_sha: &str,
        max_bytes: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<u8>> {
        let RepoRef { owner, repo, git_ref } = target;
        validate_repo_coord(owner, "owner")?;
        validate_repo_coord(repo, "repository")?;
        validate_git_ref(git_ref)?;
        if !is_git_object_id(blob_sha) {
            return Err(IdeError::invalid("invalid Git blob SHA"));
        }
        // Base64 expands by ~4/3 plus JSON wrapper.
        let json_limit = max_bytes.saturating_mul(2).saturating_add(4096);
        let blob_url = format!("https://api.github.com/repos/{owner}/{repo}/git/blobs/{blob_sha}");
        let bytes = match self.get_github_json(&blob_url, json_limit, cancel) {
            Ok(text) => {
                let parsed: BlobResponse = serde_json::from_str(&text)
                    .map_err(|e| IdeError::new(ErrorKind::Protocol, format!("invalid Git blob JSON: {e}")))?;
                if parsed.encoding != "base64" {
                    return Err(IdeError::new(
                        ErrorKind::Protocol,
                        format!("unsupported Git blob encoding {:?}", parsed.encoding),
                    ));
                }
                let cleaned: Vec<u8> = parsed.content.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(cleaned)
                    .map_err(|e| IdeError::new(ErrorKind::Protocol, format!("invalid base64 blob: {e}")))?;
                if bytes.len() as u64 > max_bytes {
                    return Err(IdeError::invalid(format!("{repo_path}: exceeds {} KiB limit", max_bytes >> 10)));
                }
                bytes
            }
            Err(api_err) => {
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                // Fallback for unauthenticated public GitHub API rate limits.
                let encoded_ref = encode_url_segment(git_ref);
                let encoded_path = repo_path.split('/').map(encode_url_segment).collect::<Vec<_>>().join("/");
                let raw_url = format!("https://raw.githubusercontent.com/{owner}/{repo}/{encoded_ref}/{encoded_path}");
                let tmp = tempfile::NamedTempFile::new()?;
                let silent = |_: ide_tools::InstallEvent| {};
                self.raw_http.download(&raw_url, tmp.path(), Some(max_bytes), cancel, &silent).map_err(|_| api_err)?;
                let bytes = std::fs::read(tmp.path())?;
                if bytes.len() as u64 > max_bytes {
                    return Err(IdeError::invalid(format!("{repo_path}: exceeds {} KiB limit", max_bytes >> 10)));
                }
                bytes
            }
        };
        // The raw fallback reads `git_ref`, which may have moved since the tree was listed.
        if !git_blob_id(&bytes).eq_ignore_ascii_case(blob_sha) {
            return Err(IdeError::new(
                ErrorKind::Protocol,
                format!("{repo_path}: downloaded content does not match Git blob {blob_sha}"),
            ));
        }
        Ok(bytes)
    }
}

/// A 40-digit hex SHA-1 Git object id (GitHub does not host SHA-256 repositories).
fn is_git_object_id(id: &str) -> bool {
    id.len() == 40 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Git's object id for a blob holding `bytes`.
fn git_blob_id(bytes: &[u8]) -> String {
    use sha1::Digest as _;
    let mut hasher = sha1::Sha1::new();
    hasher.update(format!("blob {}\0", bytes.len()).as_bytes());
    hasher.update(bytes);
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn encode_url_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn validate_repo_coord(value: &str, what: &str) -> IdeResult<()> {
    if value.is_empty()
        || value.len() > 100
        || value == "."
        || value == ".."
        || !value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(IdeError::invalid(format!("Invalid GitHub {what} {value:?}")));
    }
    Ok(())
}

fn validate_git_ref(git_ref: &str) -> IdeResult<()> {
    if git_ref.is_empty()
        || git_ref.len() > 200
        || git_ref.starts_with('-')
        || git_ref.contains("..")
        || git_ref.bytes().any(|b| b.is_ascii_control() || matches!(b, b' ' | b'?' | b'#' | b'\\' | b'~' | b'^' | b':'))
    {
        return Err(IdeError::invalid(format!("Invalid Git ref {git_ref:?}")));
    }
    Ok(())
}

fn normalize_subpath(raw: &str) -> IdeResult<Option<String>> {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Ok(None);
    }
    let stripped = trimmed.strip_suffix("/SKILL.md").unwrap_or(if trimmed == "SKILL.md" { "" } else { trimmed });
    if stripped.is_empty() {
        return Ok(None);
    }
    let mut parts = Vec::new();
    for seg in stripped.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains('\\') {
            return Err(IdeError::invalid(format!("Invalid skill path {raw:?}")));
        }
        parts.push(seg);
    }
    Ok(Some(parts.join("/")))
}

/// Parses `owner/repo[/path][@ref]`, `owner/repo#ref`, GitHub URLs, and `skills.sh` URLs.
pub fn parse_source(input: &str) -> IdeResult<ParsedSource> {
    let s = input.trim();
    if s.is_empty() {
        return Err(IdeError::invalid("Enter a GitHub repository such as owner/repo or owner/repo@skill"));
    }

    // Pasted https://skills.sh/<owner>/<repo>[/<skill>] URL -> resolve directly from GitHub.
    if let Some(rest) = s.strip_prefix("https://skills.sh/").or_else(|| s.strip_prefix("http://skills.sh/")) {
        let rest = rest.split(['?', '#']).next().unwrap_or(rest).trim_matches('/');
        let parts: Vec<&str> = rest.split('/').filter(|p| !p.is_empty()).collect();
        if parts.len() < 2 || parts.len() > 3 {
            return Err(IdeError::invalid("Expected https://skills.sh/<owner>/<repo>[/<skill>]"));
        }
        validate_repo_coord(parts[0], "owner")?;
        validate_repo_coord(parts[1], "repository")?;
        let skill_filter = if parts.len() == 3 {
            let name = parts[2].trim();
            if !valid_skill_name(name) {
                return Err(IdeError::invalid(format!("Invalid skill name {name:?}")));
            }
            Some(name.to_owned())
        } else {
            None
        };
        return Ok(ParsedSource {
            owner: parts[0].to_owned(),
            repo: parts[1].to_owned(),
            explicit_ref: None,
            ref_or_skill: None,
            subpath: None,
            skill_filter,
        });
    }

    // Full GitHub HTTPS URL.
    if let Some(rest) = s.strip_prefix("https://github.com/").or_else(|| s.strip_prefix("http://github.com/")) {
        let (path_part, hash_ref) = match rest.split_once('#') {
            Some((p, h)) if !h.is_empty() => (p, Some(h)),
            _ => (rest.split('?').next().unwrap_or(rest), None),
        };
        let parts: Vec<&str> = path_part.trim_matches('/').split('/').filter(|p| !p.is_empty()).collect();
        if parts.len() < 2 {
            return Err(IdeError::invalid("Expected https://github.com/<owner>/<repo>"));
        }
        let owner = parts[0];
        let repo = parts[1].strip_suffix(".git").unwrap_or(parts[1]);
        validate_repo_coord(owner, "owner")?;
        validate_repo_coord(repo, "repository")?;
        if parts.len() == 2 {
            if let Some(r) = hash_ref {
                validate_git_ref(r)?;
            }
            return Ok(ParsedSource {
                owner: owner.to_owned(),
                repo: repo.to_owned(),
                explicit_ref: hash_ref.map(str::to_owned),
                ref_or_skill: None,
                subpath: None,
                skill_filter: None,
            });
        }
        if matches!(parts[2], "tree" | "blob") {
            if parts.len() < 4 {
                return Err(IdeError::invalid("Expected https://github.com/<owner>/<repo>/tree/<ref>[/<path>]"));
            }
            let git_ref = parts[3];
            validate_git_ref(git_ref)?;
            let subpath = if parts.len() > 4 { normalize_subpath(&parts[4..].join("/"))? } else { None };
            return Ok(ParsedSource {
                owner: owner.to_owned(),
                repo: repo.to_owned(),
                explicit_ref: Some(git_ref.to_owned()),
                ref_or_skill: None,
                subpath,
                skill_filter: None,
            });
        }
        return Err(IdeError::invalid(
            "Unsupported GitHub URL path; use https://github.com/<owner>/<repo>[/tree/<ref>/<path>]",
        ));
    }

    if s.contains("://") {
        return Err(IdeError::invalid("Only GitHub (`owner/repo`) sources are supported"));
    }

    // Shorthand: `owner/repo[/subpath][@ref|#ref]` or `owner/repo@skill`.
    let (lhs, explicit_hash_ref) = match s.split_once('#') {
        Some((l, r)) => {
            validate_git_ref(r)?;
            (l, Some(r.to_owned()))
        }
        None => (s, None),
    };
    let (path_spec, at_suffix) = match lhs.rsplit_once('@') {
        Some((l, r)) if explicit_hash_ref.is_none() => {
            if r.is_empty() {
                return Err(IdeError::invalid("Missing ref or skill name after `@`"));
            }
            validate_git_ref(r)?;
            (l, Some(r.to_owned()))
        }
        _ => (lhs, None),
    };
    let segs: Vec<&str> = path_spec.trim_matches('/').split('/').filter(|p| !p.is_empty()).collect();
    if segs.len() < 2 {
        return Err(IdeError::invalid("Expected `<owner>/<repo>` (for example `vercel-labs/agent-skills`)"));
    }
    let owner = segs[0];
    let repo = segs[1].strip_suffix(".git").unwrap_or(segs[1]);
    validate_repo_coord(owner, "owner")?;
    validate_repo_coord(repo, "repository")?;
    let subpath = if segs.len() > 2 { normalize_subpath(&segs[2..].join("/"))? } else { None };

    // When a subpath is already present (`owner/repo/skills/foo@v1`), `@v1` is unambiguously a Git ref.
    // On bare `owner/repo@suffix`, `suffix` may be either a Git ref (`main`, `v1.0.0`) or a skill name (`find-skills`).
    let (explicit_ref, ref_or_skill) = if let Some(h) = explicit_hash_ref {
        (Some(h), None)
    } else if subpath.is_some() {
        (at_suffix, None)
    } else {
        (None, at_suffix)
    };

    Ok(ParsedSource {
        owner: owner.to_owned(),
        repo: repo.to_owned(),
        explicit_ref,
        ref_or_skill,
        subpath,
        skill_filter: None,
    })
}

fn valid_skill_name(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Resolves `source` and lists matching `SKILL.md` directories in the repository.
pub fn browse_skills(
    fetcher: &dyn SkillSourceFetcher,
    source: &str,
    cancel: &CancellationToken,
) -> IdeResult<RemoteSkillBrowseResult> {
    let parsed = parse_source(source)?;
    let (git_ref, tree, skill_filter) = if let Some(explicit_ref) = parsed.explicit_ref {
        let tree =
            fetcher.git_tree(RepoRef { owner: &parsed.owner, repo: &parsed.repo, git_ref: &explicit_ref }, cancel)?;
        (explicit_ref, tree, parsed.skill_filter)
    } else if let Some(suffix) = parsed.ref_or_skill {
        // Try `suffix` as a Git ref first; if absent, fall back to the default branch and treat `suffix` as a skill filter.
        match fetcher.git_tree(RepoRef { owner: &parsed.owner, repo: &parsed.repo, git_ref: &suffix }, cancel) {
            Ok(tree) => (suffix, tree, parsed.skill_filter),
            Err(_) => {
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                let default_branch = fetcher.default_branch(&parsed.owner, &parsed.repo, cancel)?;
                let tree = fetcher
                    .git_tree(RepoRef { owner: &parsed.owner, repo: &parsed.repo, git_ref: &default_branch }, cancel)?;
                (default_branch, tree, Some(suffix))
            }
        }
    } else {
        let default_branch = fetcher.default_branch(&parsed.owner, &parsed.repo, cancel)?;
        let tree =
            fetcher.git_tree(RepoRef { owner: &parsed.owner, repo: &parsed.repo, git_ref: &default_branch }, cancel)?;
        (default_branch, tree, parsed.skill_filter)
    };

    let mut skill_dirs: Vec<(String, String)> = Vec::new();
    for entry in &tree.tree {
        if entry.kind != "blob" {
            continue;
        }
        if entry.path == "SKILL.md" {
            let fallback = sanitize_repo_as_skill_name(&parsed.repo);
            skill_dirs.push((String::new(), fallback));
        } else if let Some(dir) = entry.path.strip_suffix("/SKILL.md")
            && let Some(folder) = dir.rsplit('/').next()
            && !folder.starts_with('.')
        {
            skill_dirs.push((dir.to_owned(), folder.to_owned()));
        }
    }

    let mut candidates = Vec::new();
    for (dir, folder_name) in skill_dirs {
        if let Some(sub) = parsed.subpath.as_deref()
            && dir != sub
            && !dir.starts_with(&format!("{sub}/"))
        {
            continue;
        }
        if let Some(filter) = skill_filter.as_deref()
            && !folder_name.eq_ignore_ascii_case(filter)
            && !dir.eq_ignore_ascii_case(filter)
        {
            continue;
        }
        let prefix = if dir.is_empty() { String::new() } else { format!("{dir}/") };
        let mut file_count = 0u32;
        let mut total_bytes = 0u64;
        for e in &tree.tree {
            if e.kind == "blob" && (dir.is_empty() || e.path.starts_with(&prefix)) {
                file_count = file_count.saturating_add(1);
                total_bytes = total_bytes.saturating_add(e.size.unwrap_or(0));
            }
        }
        candidates.push(RemoteSkillCandidate { folder_name, subpath: dir, file_count, total_bytes });
    }
    candidates.sort_by(|a, b| a.folder_name.cmp(&b.folder_name).then_with(|| a.subpath.cmp(&b.subpath)));

    if candidates.is_empty() {
        return Err(IdeError::not_found(format!("No SKILL.md found in {}/{} ({git_ref})", parsed.owner, parsed.repo)));
    }

    Ok(RemoteSkillBrowseResult {
        owner: parsed.owner,
        repo: parsed.repo,
        git_ref,
        tree_sha: tree.sha,
        truncated: tree.truncated,
        skills: candidates,
    })
}

fn sanitize_repo_as_skill_name(repo: &str) -> String {
    let mut out = String::new();
    for c in repo.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if (c == '-' || c == '_' || c == '.') && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 64 {
            break;
        }
    }
    out.trim_matches('-').to_owned()
}

pub(crate) struct FetchedSubtree {
    pub tree_sha: String,
    pub normalized_subpath: String,
    pub files: Vec<RemoteSkillFile>,
    pub scan_warnings: Vec<SkillScanWarning>,
    /// `(relative_path, bytes, executable)` for safe non-symlink files to write on disk.
    pub regular_files: Vec<(PathBuf, Vec<u8>, bool)>,
    /// `(relative_path, relative_target)` for safe internal symlinks.
    pub in_root_symlinks: Vec<(PathBuf, PathBuf)>,
}

struct PreparedSkillBundle {
    tree_sha: String,
    skill_name: String,
    description: String,
    skill_markdown: String,
    files: Vec<RemoteSkillFile>,
    scan_warnings: Vec<SkillScanWarning>,
    /// `(relative_path, bytes, executable)` for safe non-symlink files to write on disk;
    /// `in_root_symlinks` holds `(relative_path, relative_target)` for safe internal symlinks.
    regular_files: Vec<(PathBuf, Vec<u8>, bool)>,
    in_root_symlinks: Vec<(PathBuf, PathBuf)>,
}

/// Fetches `target`'s tree (or exactly `pinned_tree_sha` when set) and scans `subpath` with hardened
/// symlink-graph, executable-script, and hidden-Unicode checks.
#[allow(clippy::too_many_arguments)]
pub(crate) fn fetch_and_scan_subtree(
    fetcher: &dyn SkillSourceFetcher,
    target: RepoRef<'_>,
    subpath: &str,
    pinned_tree_sha: Option<&str>,
    max_files: usize,
    max_subtree_bytes: u64,
    noun: &str,
    cancel: &CancellationToken,
) -> IdeResult<FetchedSubtree> {
    let RepoRef { owner, repo, git_ref } = target;
    validate_repo_coord(owner, "owner")?;
    validate_repo_coord(repo, "repository")?;
    validate_git_ref(git_ref)?;
    let normalized_subpath = normalize_subpath(subpath)?.unwrap_or_default();

    let tree = match pinned_tree_sha {
        Some(sha) => {
            if !is_git_object_id(sha) {
                return Err(IdeError::invalid(format!("Preview the {noun} again before installing it")));
            }
            let tree = fetcher.git_tree(RepoRef { owner, repo, git_ref: sha }, cancel)?;
            if !tree.sha.eq_ignore_ascii_case(sha) {
                return Err(IdeError::new(
                    ErrorKind::Protocol,
                    format!("{owner}/{repo}: GitHub returned tree {} instead of the previewed tree {sha}", tree.sha),
                ));
            }
            tree
        }
        None => fetcher.git_tree(target, cancel)?,
    };
    if tree.truncated {
        return Err(IdeError::new(
            ErrorKind::Protocol,
            format!(
                "{owner}/{repo}@{git_ref}: GitHub returned a truncated file listing; the {noun} cannot be verified"
            ),
        ));
    }
    let prefix = if normalized_subpath.is_empty() { String::new() } else { format!("{normalized_subpath}/") };

    let subtree_entries: Vec<&GitTreeEntry> = tree
        .tree
        .iter()
        .filter(|e| {
            e.kind == "blob" && if prefix.is_empty() { !e.path.is_empty() } else { e.path.starts_with(&prefix) }
        })
        .collect();

    if subtree_entries.is_empty() {
        return Err(IdeError::not_found(format!(
            "{} path {:?} was not found in {owner}/{repo}@{git_ref}",
            capitalize(noun),
            normalized_subpath
        )));
    }
    if subtree_entries.len() > max_files {
        return Err(IdeError::invalid(format!(
            "{} exceeds maximum of {max_files} files ({} found)",
            capitalize(noun),
            subtree_entries.len()
        )));
    }

    let declared_total: u64 = subtree_entries.iter().map(|e| e.size.unwrap_or(0)).sum();
    if declared_total > max_subtree_bytes {
        return Err(IdeError::invalid(format!(
            "{} exceeds {} MiB size cap",
            capitalize(noun),
            max_subtree_bytes >> 20
        )));
    }

    let mut files = Vec::with_capacity(subtree_entries.len());
    let mut scan_warnings = Vec::new();
    let mut regular_files = Vec::new();
    let mut symlinks: Vec<(PathBuf, String, String)> = Vec::new();
    let mut actual_total = 0u64;

    for entry in subtree_entries {
        let rel_str = if prefix.is_empty() {
            entry.path.as_str()
        } else {
            entry.path.strip_prefix(&prefix).unwrap_or(entry.path.as_str())
        };
        let rel_path = validate_rel_skill_file(rel_str)?;
        let is_symlink = entry.mode == "120000";
        let is_exec_mode = entry.mode == "100755";

        let bytes = fetcher.read_blob(
            target,
            &entry.path,
            &entry.sha,
            MAX_SINGLE_BLOB_BYTES.min(max_subtree_bytes - actual_total),
            cancel,
        )?;
        actual_total = actual_total.saturating_add(bytes.len() as u64);
        if actual_total > max_subtree_bytes {
            return Err(IdeError::invalid(format!(
                "{} exceeds {} MiB size cap",
                capitalize(noun),
                max_subtree_bytes >> 20
            )));
        }

        if is_symlink {
            let target_raw = String::from_utf8_lossy(&bytes).trim().to_owned();
            symlinks.push((rel_path, rel_str.to_owned(), target_raw));
            files.push(RemoteSkillFile {
                path: rel_str.to_owned(),
                size: bytes.len() as u64,
                executable: false,
                symlink: true,
            });
            continue;
        }

        let has_shebang = bytes.starts_with(b"#!");
        let is_script_path = is_executable_or_script_path(&rel_path);
        if is_exec_mode || has_shebang || is_script_path {
            let reason = if is_exec_mode {
                "executable file mode (100755)"
            } else if has_shebang {
                "script with `#!` interpreter header"
            } else {
                "bundled script or native binary"
            };
            scan_warnings.push(SkillScanWarning {
                kind: SkillScanWarningKind::ExecutableScript,
                file: rel_str.to_owned(),
                message: format!("Contains {reason}"),
            });
        }

        if let Ok(text) = std::str::from_utf8(&bytes) {
            scan_hidden_unicode(rel_str, text, &mut scan_warnings);
            if rel_str == "SKILL.md" || rel_str.ends_with("/SKILL.md") {
                for tool in frontmatter_shell_tools(text) {
                    scan_warnings.push(SkillScanWarning {
                        kind: SkillScanWarningKind::AllowedToolsShell,
                        file: rel_str.to_owned(),
                        message: format!("`allowed-tools` grants shell/command execution (`{tool}`)"),
                    });
                }
            }
        }

        files.push(RemoteSkillFile {
            path: rel_str.to_owned(),
            size: bytes.len() as u64,
            executable: is_exec_mode || has_shebang,
            symlink: false,
        });
        regular_files.push((rel_path, bytes, is_exec_mode));
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    regular_files.sort_by(|a, b| a.0.cmp(&b.0));

    let graph = SymlinkGraph::new(symlinks.iter().map(|(path, _, target)| (path.as_path(), target.as_str())));
    for path in regular_files.iter().map(|(p, _, _)| p).chain(symlinks.iter().map(|(p, _, _)| p)) {
        if let Some(link) = graph.symlink_ancestor(path) {
            return Err(IdeError::invalid(format!(
                "{} entry {:?} is inside symlink {link:?}; the repository tree is malformed",
                capitalize(noun),
                path.display().to_string()
            )));
        }
    }
    let mut in_root_symlinks = Vec::new();
    for (rel_path, rel_str, target_raw) in symlinks {
        if graph.stays_inside(&rel_path, &target_raw) {
            in_root_symlinks.push((rel_path, PathBuf::from(target_raw)));
        } else {
            scan_warnings.push(SkillScanWarning {
                kind: SkillScanWarningKind::OutOfRootSymlink,
                file: rel_str,
                message: format!("Symlink target {target_raw:?} leaves the {noun} folder (omitted on install)"),
            });
        }
    }
    in_root_symlinks.sort();

    Ok(FetchedSubtree { tree_sha: tree.sha, normalized_subpath, files, scan_warnings, regular_files, in_root_symlinks })
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        None => String::new(),
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
    }
}

/// Fetches `target`'s tree (or exactly the tree `pinned_tree_sha` when set) and scans the `subpath` subtree.
fn fetch_and_scan_bundle(
    fetcher: &dyn SkillSourceFetcher,
    target: RepoRef<'_>,
    subpath: &str,
    pinned_tree_sha: Option<&str>,
    cancel: &CancellationToken,
) -> IdeResult<PreparedSkillBundle> {
    let RepoRef { repo, .. } = target;
    let mut sub = fetch_and_scan_subtree(
        fetcher,
        target,
        subpath,
        pinned_tree_sha,
        MAX_SKILL_FILES,
        MAX_SKILL_SUBTREE_BYTES,
        "skill",
        cancel,
    )?;

    let skill_bytes = sub
        .regular_files
        .iter()
        .find(|(p, _, _)| p == Path::new("SKILL.md"))
        .map(|(_, b, _)| b.as_slice())
        .ok_or_else(|| IdeError::invalid("Selected folder does not contain a regular SKILL.md file"))?;
    let skill_markdown =
        std::str::from_utf8(skill_bytes).map_err(|_| IdeError::invalid("SKILL.md is not valid UTF-8 text"))?.to_owned();

    let folder_hint = sub
        .normalized_subpath
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| sanitize_repo_as_skill_name(repo));

    // Strip any `SKILL.md` shell-tool warnings already collected so `parse_skill_markdown_metadata` emits them in order.
    sub.scan_warnings.retain(|w| !(w.kind == SkillScanWarningKind::AllowedToolsShell && w.file == "SKILL.md"));
    let parsed_meta = parse_skill_markdown_metadata(&folder_hint, &skill_markdown)?;
    for tool in &parsed_meta.shell_tools {
        sub.scan_warnings.push(SkillScanWarning {
            kind: SkillScanWarningKind::AllowedToolsShell,
            file: "SKILL.md".into(),
            message: format!("`allowed-tools` grants shell/command execution (`{tool}`)"),
        });
    }

    Ok(PreparedSkillBundle {
        tree_sha: sub.tree_sha,
        skill_name: parsed_meta.name,
        description: parsed_meta.description,
        skill_markdown,
        files: sub.files,
        scan_warnings: sub.scan_warnings,
        regular_files: sub.regular_files,
        in_root_symlinks: sub.in_root_symlinks,
    })
}

struct ParsedSkillMetadata {
    name: String,
    description: String,
    shell_tools: Vec<String>,
}

fn parse_skill_markdown_metadata(folder_hint: &str, markdown: &str) -> IdeResult<ParsedSkillMetadata> {
    let mut name: Option<String> = None;
    let mut description: Option<String> = None;

    let normalized = markdown.strip_prefix('\u{feff}').unwrap_or(markdown);
    if let Some(after_open) = normalized.strip_prefix("---\n").or_else(|| normalized.strip_prefix("---\r\n")) {
        for raw_line in after_open.lines() {
            let trimmed_end = raw_line.trim_end_matches('\r');
            if matches!(trimmed_end.trim(), "---" | "...") {
                break;
            }
            let trimmed = trimmed_end.trim();
            if trimmed.is_empty()
                || trimmed.starts_with('#')
                || trimmed_end.starts_with(' ')
                || trimmed_end.starts_with('\t')
            {
                continue;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = unquote(v.trim());
                match key.as_str() {
                    "name" if !val.is_empty() => name = Some(val.to_owned()),
                    "description" if !val.is_empty() && !is_block_scalar_header(val) => {
                        description = Some(val.to_owned());
                    }
                    _ => {}
                }
            }
        }
    }

    let skill_name = name.unwrap_or_else(|| folder_hint.to_owned());
    if !valid_skill_name(&skill_name) {
        return Err(IdeError::invalid(format!(
            "Skill name {skill_name:?} must be 1-64 lowercase letters, digits, or hyphens"
        )));
    }
    let description = description.unwrap_or_default();
    Ok(ParsedSkillMetadata { name: skill_name, description, shell_tools: frontmatter_shell_tools(markdown) })
}

/// `|`, `>`, and their chomping/indentation variants (`>-`, `|+`, `|2-`, ...).
fn is_block_scalar_header(val: &str) -> bool {
    let mut chars = val.chars();
    matches!(chars.next(), Some('|' | '>')) && chars.all(|c| matches!(c, '+' | '-' | '1'..='9'))
}

/// Shell-capable entries granted by `allowed-tools` in the frontmatter.
///
/// This deliberately over-approximates YAML instead of parsing it: every token of the value — inline,
/// block scalar, flow or block sequence, continuation lines — is checked, and tokens a YAML loader could
/// turn into something else (aliases, escape sequences) count as grants. So does the value of a top-level
/// key that isn't written as a plain word, which may spell `allowed-tools` in another way. A false positive
/// only adds a warning; a missed grant hides one.
fn frontmatter_shell_tools(markdown: &str) -> Vec<String> {
    let text = markdown.strip_prefix('\u{feff}').unwrap_or(markdown);
    let mut lines = text.split('\n').skip_while(|l| l.trim().is_empty());
    if lines.next().map(str::trim) != Some("---") {
        return Vec::new();
    }
    // An indented `---` is text of a block scalar. YAML 1.1 also breaks lines at the characters below.
    let lines: Vec<&str> = lines
        .take_while(|l| l.trim_end() != "---")
        .flat_map(|l| l.split(['\r', '\u{85}', '\u{2028}', '\u{2029}']))
        .collect();
    let indent = |line: &str| line.len() - line.trim_start().len();
    let is_content = |line: &str| !line.trim().is_empty() && !line.trim_start().starts_with('#');
    let top = lines.iter().find(|l| is_content(l)).map_or(0, |l| indent(l));
    let mut tools: Vec<String> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let rest = match after_allowed_tools_key(line) {
            Some(rest) => rest,
            None if is_content(line) && indent(line) <= top && !is_harmless_top_level_line(line.trim_start()) => line,
            None => {
                i += 1;
                continue;
            }
        };
        let mut value = rest.to_owned();
        i += 1;
        while i < lines.len() && !is_plain_top_level_key(lines[i]) {
            value.push('\n');
            value.push_str(lines[i]);
            i += 1;
        }
        for token in value_tokens(&value) {
            let grants_shell = is_shell_tool_entry(&token) || token.starts_with('*') || token.contains('\\');
            if grants_shell && !tools.contains(&token) {
                tools.push(token);
            }
        }
    }
    tools
}

/// The text after an `allowed-tools` / `allowed_tools` / `allowedTools` key anywhere on `line`
/// (quoted keys and flow mappings included).
fn after_allowed_tools_key(line: &str) -> Option<&str> {
    let lower = line.to_ascii_lowercase();
    ["allowed-tools", "allowed_tools", "allowedtools", "allowed tools"]
        .iter()
        .filter_map(|key| lower.find(key).map(|pos| pos + key.len()))
        .min()
        .map(|end| &line[end..])
}

/// An unindented `key:` line whose key is a plain word, which ends the previous key's value.
fn is_plain_top_level_key(line: &str) -> bool {
    if !line.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
        return false;
    }
    let Some((key, rest)) = line.split_once(':') else { return false };
    key.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ' '))
        && (rest.is_empty() || rest.starts_with([' ', '\t']))
}

/// A top-level line that cannot be an `allowed-tools` key: a plain or simply quoted key, or an item of a list.
fn is_harmless_top_level_line(line: &str) -> bool {
    let quoted_key = |quote: char| {
        line.strip_prefix(quote).and_then(|l| l.split_once(quote)).is_some_and(|(key, rest)| {
            !key.contains('\\')
                && rest.trim_start().strip_prefix(':').is_some_and(|v| v.is_empty() || v.starts_with(' '))
        })
    };
    is_plain_top_level_key(line)
        || line == "-"
        || line.starts_with("- ")
        || line.starts_with("-\t")
        || quoted_key('"')
        || quoted_key('\'')
}

/// Splits a YAML value into candidate tool entries, keeping `Tool(args with spaces, commas)` whole.
fn value_tokens(value: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut depth = 0usize;
    let mut flush = |cur: &mut String| {
        let tok = cur.trim_start_matches([':', '-', '?', '&', '!', '|', '>']);
        if !tok.is_empty() && !is_block_scalar_header(tok) {
            out.push(tok.to_owned());
        }
        cur.clear();
    };
    for ch in value.chars() {
        match ch {
            '(' => {
                depth += 1;
                cur.push(ch);
            }
            ')' => {
                depth = depth.saturating_sub(1);
                cur.push(ch);
            }
            c if depth == 0 && (c.is_whitespace() || matches!(c, ',' | '[' | ']' | '{' | '}' | '"' | '\'')) => {
                flush(&mut cur)
            }
            _ => cur.push(ch),
        }
    }
    flush(&mut cur);
    out
}

fn is_shell_tool_entry(entry: &str) -> bool {
    let head = entry.split(['(', ':', '/']).next().unwrap_or(entry).trim().to_ascii_lowercase();
    matches!(
        head.as_str(),
        "*" | "bash"
            | "sh"
            | "zsh"
            | "shell"
            | "terminal"
            | "cmd"
            | "powershell"
            | "pwsh"
            | "run_command"
            | "exec"
            | "execute"
    )
}

fn validate_rel_skill_file(rel: &str) -> IdeResult<PathBuf> {
    if rel.is_empty() || rel.contains('\\') {
        return Err(IdeError::invalid(format!("Invalid relative file path {rel:?}")));
    }
    let path = Path::new(rel);
    if !path.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(IdeError::invalid(format!("Path {rel:?} escapes the skill folder")));
    }
    Ok(path.to_path_buf())
}

/// The symlinks of one skill bundle, keyed by case-folded path so a link named `Dir` is also found as
/// `dir` (macOS and Windows file systems ignore case).
struct SymlinkGraph {
    links: HashMap<Vec<String>, String>,
}

/// Maximum symlinks followed while resolving one target (Linux's `MAXSYMLINKS`).
const MAX_SYMLINK_HOPS: usize = 40;

impl SymlinkGraph {
    fn new<'a>(links: impl Iterator<Item = (&'a Path, &'a str)>) -> Self {
        Self { links: links.map(|(path, target)| (fold_path(path), target.to_owned())).collect() }
    }

    /// The nearest symlink among `path`'s ancestors, if any.
    fn symlink_ancestor(&self, path: &Path) -> Option<String> {
        let folded = fold_path(path);
        (1..folded.len()).find(|&len| self.links.contains_key(&folded[..len])).map(|len| folded[..len].join("/"))
    }

    /// Whether `target_raw`, read from the link at `link_rel`, resolves strictly inside the skill root,
    /// following every other symlink of the bundle it passes through.
    fn stays_inside(&self, link_rel: &Path, target_raw: &str) -> bool {
        let mut dir = fold_path(link_rel);
        dir.pop();
        let Some(mut pending) = relative_link_segments(target_raw) else { return false };
        let mut hops = 0;
        while let Some(seg) = pending.pop_front() {
            if seg == ".." {
                if dir.pop().is_none() {
                    return false;
                }
                continue;
            }
            dir.push(seg);
            if let Some(next) = self.links.get(&dir) {
                hops += 1;
                let Some(mut next_segments) = relative_link_segments(next) else { return false };
                if hops > MAX_SYMLINK_HOPS {
                    return false;
                }
                dir.pop();
                next_segments.extend(pending);
                pending = next_segments;
            }
        }
        !dir.is_empty()
    }
}

/// Case-folded normal components of a validated relative path.
fn fold_path(path: &Path) -> Vec<String> {
    path.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().to_lowercase()),
            _ => None,
        })
        .collect()
}

/// Case-folded segments of a relative symlink target without `.`; `None` for absolute or Windows-style targets.
fn relative_link_segments(target_raw: &str) -> Option<VecDeque<String>> {
    if target_raw.is_empty()
        || target_raw.starts_with('/')
        || target_raw.starts_with('~')
        || target_raw.contains('\\')
        || target_raw.as_bytes().get(1) == Some(&b':')
    {
        return None;
    }
    Some(target_raw.split('/').filter(|s| !s.is_empty() && *s != ".").map(str::to_lowercase).collect())
}

fn is_executable_or_script_path(rel: &Path) -> bool {
    if rel.components().next().and_then(|c| c.as_os_str().to_str()) == Some("scripts") {
        return true;
    }
    rel.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| SCRIPT_EXTENSIONS.iter().any(|s| ext.eq_ignore_ascii_case(s)))
}

fn is_hidden_or_bidi_unicode(ch: char, at_file_start: bool) -> Option<&'static str> {
    match ch {
        '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{061C}' | '\u{200E}' | '\u{200F}' => {
            Some("bidirectional control character")
        }
        '\u{200B}'..='\u{200D}' | '\u{2060}' => Some("zero-width character"),
        '\u{FEFF}' if !at_file_start => Some("zero-width no-break space"),
        '\u{E0000}'..='\u{E007F}' | '\u{E0100}'..='\u{E01EF}' => Some("invisible Unicode tag/variation character"),
        _ => None,
    }
}

fn scan_hidden_unicode(file: &str, text: &str, warnings: &mut Vec<SkillScanWarning>) {
    for (line_idx, line) in text.lines().enumerate() {
        for (char_idx, ch) in line.chars().enumerate() {
            let at_start = line_idx == 0 && char_idx == 0;
            if let Some(label) = is_hidden_or_bidi_unicode(ch, at_start) {
                warnings.push(SkillScanWarning {
                    kind: SkillScanWarningKind::HiddenUnicode,
                    file: file.to_owned(),
                    message: format!("Line {} contains {} (U+{:04X})", line_idx + 1, label, ch as u32),
                });
                // Report once per file to keep the warning list readable.
                return;
            }
        }
    }
}

/// Creates the missing parent directories of `rel` under `root`, refusing to pass through a symlink or
/// anything else that is not a real directory.
fn create_parent_dirs_no_follow(root: &Path, rel: &Path) -> IdeResult<()> {
    let mut dir = root.to_path_buf();
    let Some(parent) = rel.parent() else { return Ok(()) };
    for component in parent.components() {
        dir.push(component);
        match std::fs::symlink_metadata(&dir) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                return Err(IdeError::invalid(format!(
                    "Skill path {:?} passes through a symlink or file",
                    rel.display().to_string()
                )));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir(&dir)?,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

/// Creates `target` below the existing `anchor` (the home or project folder) without following a
/// symlink in any directory between them, the harness store root included.
fn create_dirs_below_anchor(anchor: &Path, target: &Path) -> IdeResult<()> {
    if !anchor.is_dir() {
        return Err(IdeError::not_found(format!("{} does not exist", anchor.display())));
    }
    let rel = target
        .strip_prefix(anchor)
        .map_err(|_| IdeError::invalid(format!("{} is outside {}", target.display(), anchor.display())))?;
    let mut dir = anchor.to_path_buf();
    for component in rel.components() {
        if !matches!(component, Component::Normal(_)) {
            return Err(IdeError::invalid(format!("{} is not a plain path below the store", target.display())));
        }
        dir.push(component);
        match std::fs::symlink_metadata(&dir) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                return Err(IdeError::invalid(format!("{} passes through a symlink or file", dir.display())));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir(&dir)?,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

/// Whether the symlink at `link` resolves strictly inside `root` (canonical), following links on disk.
/// Components that do not exist are resolved lexically.
#[cfg(unix)]
fn link_resolves_inside(root: &Path, link: &Path) -> bool {
    let (Some(parent), Ok(target)) = (link.parent(), std::fs::read_link(link)) else { return false };
    let Ok(mut dir) = std::fs::canonicalize(parent) else { return false };
    if !dir.starts_with(root) || target.is_absolute() {
        return false;
    }
    let mut pending: VecDeque<PathBuf> = target.components().map(|c| PathBuf::from(c.as_os_str())).collect();
    let mut hops = 0;
    while let Some(seg) = pending.pop_front() {
        match seg.to_str() {
            Some(".") => continue,
            Some("..") => {
                if dir == root {
                    return false;
                }
                dir.pop();
                continue;
            }
            _ => {}
        }
        let next = dir.join(&seg);
        match std::fs::symlink_metadata(&next) {
            Ok(meta) if meta.file_type().is_symlink() => {
                hops += 1;
                let Ok(next_target) = std::fs::read_link(&next) else { return false };
                if hops > MAX_SYMLINK_HOPS || next_target.is_absolute() {
                    return false;
                }
                for c in next_target.components().rev() {
                    pending.push_front(PathBuf::from(c.as_os_str()));
                }
            }
            _ => dir = next,
        }
    }
    dir != root
}

/// Previews a single skill from `target` (`subpath`) and runs the static security scan.
pub fn preview_skill(
    fetcher: &dyn SkillSourceFetcher,
    target: RepoRef<'_>,
    subpath: &str,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<RemoteSkillPreview> {
    let RepoRef { owner, repo, git_ref } = target;
    let bundle = fetch_and_scan_bundle(fetcher, target, subpath, None, cancel)?;
    let already_installed_user = user_home.is_some_and(|h| h.join(".agents/skills").join(&bundle.skill_name).exists());
    let already_installed_workspace =
        workspace_root.is_some_and(|w| w.join(".agents/skills").join(&bundle.skill_name).exists());
    Ok(RemoteSkillPreview {
        owner: owner.to_owned(),
        repo: repo.to_owned(),
        git_ref: git_ref.to_owned(),
        tree_sha: bundle.tree_sha,
        subpath: normalize_subpath(subpath)?.unwrap_or_default(),
        skill_name: bundle.skill_name,
        description: bundle.description,
        skill_markdown: bundle.skill_markdown,
        files: bundle.files,
        scan_warnings: bundle.scan_warnings,
        already_installed_user,
        already_installed_workspace,
    })
}

/// Downloads only the skill's subtree, enforces static scan confirmation, and installs atomically
/// into `~/.agents/skills/<name>` (`McpScope::User`) or `<workspace>/.agents/skills/<name>` (`McpScope::Workspace`).
pub fn install_skill(
    fetcher: &dyn SkillSourceFetcher,
    req: &InstallRemoteSkillRequest,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<PathBuf> {
    // Anchored at the home or project folder: nothing below it may be a symlink, store included.
    let (anchor, target_root) = match req.scope {
        McpScope::User => {
            let home = user_home.ok_or_else(|| IdeError::unavailable("Cannot locate user home directory"))?;
            (home.to_path_buf(), home.join(".agents").join("skills"))
        }
        McpScope::Workspace => {
            let ws = workspace_root
                .ok_or_else(|| IdeError::invalid("Open a trusted project to install workspace skills"))?;
            (ws.to_path_buf(), ws.join(".agents").join("skills"))
        }
    };

    let bundle = fetch_and_scan_bundle(
        fetcher,
        RepoRef { owner: &req.owner, repo: &req.repo, git_ref: &req.git_ref },
        &req.subpath,
        Some(&req.tree_sha),
        cancel,
    )?;
    if !bundle.scan_warnings.is_empty() && !req.confirm_warnings {
        return Err(IdeError::invalid(
            "Review and confirm the static security scan warnings before installing this skill",
        ));
    }

    write_staged_subtree(
        &anchor,
        &target_root,
        &bundle.skill_name,
        req.overwrite,
        "Skill",
        &bundle.regular_files,
        &bundle.in_root_symlinks,
        &[],
    )
}

/// Atomically writes `regular_files`, `in_root_symlinks`, and `extra_files` into a staging folder
/// under `target_root`, verifies created symlinks stay inside the folder, and swaps into `<target_root>/<folder_name>`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn write_staged_subtree(
    anchor: &Path,
    target_root: &Path,
    folder_name: &str,
    overwrite: bool,
    noun_cap: &str,
    regular_files: &[(PathBuf, Vec<u8>, bool)],
    in_root_symlinks: &[(PathBuf, PathBuf)],
    extra_files: &[(&str, &[u8])],
) -> IdeResult<PathBuf> {
    create_dirs_below_anchor(anchor, target_root)?;
    if folder_name.is_empty() || !Path::new(folder_name).components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(IdeError::invalid(format!("Invalid {} folder name", noun_cap.to_ascii_lowercase())));
    }
    let final_dir = target_root.join(folder_name);
    let existing = match std::fs::symlink_metadata(&final_dir) {
        Ok(meta) if meta.is_dir() => true,
        Ok(_) => {
            return Err(IdeError::invalid(format!(
                "{} is a symlink or file, not a {} folder",
                final_dir.display(),
                noun_cap.to_ascii_lowercase()
            )));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(e.into()),
    };
    if existing && !overwrite {
        return Err(IdeError::new(
            ErrorKind::AlreadyExists,
            format!("{noun_cap} `{folder_name}` is already installed in {}", target_root.display()),
        ));
    }

    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
    let staging = target_root.join(format!(".staging-{folder_name}-{nonce}-{}", std::process::id()));
    let write_res = (|| -> IdeResult<()> {
        std::fs::create_dir_all(&staging)?;
        for (rel_path, bytes, is_exec) in regular_files {
            create_parent_dirs_no_follow(&staging, rel_path)?;
            let dest = staging.join(rel_path);
            std::fs::write(&dest, bytes)?;
            #[cfg(unix)]
            if *is_exec {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755));
            }
            #[cfg(not(unix))]
            let _ = is_exec;
        }
        for (rel_str, bytes) in extra_files {
            let rel_path = validate_rel_skill_file(rel_str)?;
            create_parent_dirs_no_follow(&staging, &rel_path)?;
            std::fs::write(staging.join(&rel_path), bytes)?;
        }
        for (rel_link, target) in in_root_symlinks {
            create_parent_dirs_no_follow(&staging, rel_link)?;
            let dest = staging.join(rel_link);
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, &dest)?;
            #[cfg(not(unix))]
            {
                let resolved = dest.parent().unwrap_or(&staging).join(target);
                if resolved.is_file() {
                    std::fs::copy(&resolved, &dest)?;
                }
            }
        }
        // Backstop for the scan's graph check: resolve every created link on disk, where the file
        // system's own case and Unicode folding apply.
        #[cfg(unix)]
        {
            let root = std::fs::canonicalize(&staging)?;
            for (rel_link, _) in in_root_symlinks {
                if !link_resolves_inside(&root, &staging.join(rel_link)) {
                    return Err(IdeError::invalid(format!(
                        "Symlink {:?} leaves the {} folder",
                        rel_link.display().to_string(),
                        noun_cap.to_ascii_lowercase()
                    )));
                }
            }
        }
        let backup = if existing {
            let bak = target_root.join(format!(".old-{folder_name}-{nonce}"));
            std::fs::rename(&final_dir, &bak)?;
            Some(bak)
        } else {
            None
        };
        if let Err(err) = std::fs::rename(&staging, &final_dir) {
            if let Some(bak) = backup {
                let _ = std::fs::rename(&bak, &final_dir);
            }
            return Err(err.into());
        }
        if let Some(bak) = backup {
            let _ = std::fs::remove_dir_all(bak);
        }
        Ok(())
    })();

    if write_res.is_err() {
        let _ = std::fs::remove_dir_all(&staging);
    }
    write_res?;
    Ok(final_dir)
}

/// Scans a local directory on disk with the same symlink-graph, executable-script, and hidden-Unicode
/// checks used for remote GitHub subtrees.
/// Content digest of a scanned local folder, used to pin a local preview to its install.
fn local_subtree_digest(regular_files: &[(PathBuf, Vec<u8>, bool)], symlinks: &[(PathBuf, PathBuf)]) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"openidea-local-subtree-v1\0");
    for (path, bytes, executable) in regular_files {
        hasher.update(b"f\0");
        hasher.update(path.to_string_lossy().replace('\\', "/").as_bytes());
        hasher.update(&[0, u8::from(*executable)]);
        hasher.update(&(bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    }
    for (path, target) in symlinks {
        hasher.update(b"l\0");
        hasher.update(path.to_string_lossy().replace('\\', "/").as_bytes());
        hasher.update(b"\0");
        hasher.update(target.to_string_lossy().replace('\\', "/").as_bytes());
        hasher.update(b"\0");
    }
    format!("local-blake3:{}", hasher.finalize().to_hex())
}

pub(crate) fn scan_local_subtree(
    dir: &Path,
    max_files: usize,
    max_subtree_bytes: u64,
    noun: &str,
) -> IdeResult<FetchedSubtree> {
    if !dir.is_dir() {
        return Err(IdeError::not_found(format!("Directory {} does not exist", dir.display())));
    }
    let mut files = Vec::new();
    let mut scan_warnings = Vec::new();
    let mut regular_files = Vec::new();
    let mut symlinks: Vec<(PathBuf, String, String)> = Vec::new();
    let mut actual_total = 0u64;

    let mut stack = vec![(dir.to_path_buf(), String::new())];
    while let Some((cur_dir, rel_prefix)) = stack.pop() {
        let mut entries: Vec<_> = std::fs::read_dir(&cur_dir)?.filter_map(Result::ok).collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                return Err(IdeError::invalid(format!(
                    "{} contains a file name that is not valid UTF-8: {}",
                    capitalize(noun),
                    entry.path().display()
                )));
            };
            if name_str == ".git" || name_str == "node_modules" || name_str == "target" {
                continue;
            }
            let rel_str = if rel_prefix.is_empty() { name_str.to_owned() } else { format!("{rel_prefix}/{name_str}") };
            let rel_path = validate_rel_skill_file(&rel_str)?;
            let full = entry.path();
            let meta = std::fs::symlink_metadata(&full)?;
            if (meta.file_type().is_symlink() || meta.file_type().is_file())
                && regular_files.len() + symlinks.len() >= max_files
            {
                return Err(IdeError::invalid(format!("{} exceeds maximum of {max_files} files", capitalize(noun))));
            }
            if meta.file_type().is_symlink() {
                let target_raw = std::fs::read_link(&full)?.to_string_lossy().replace('\\', "/");
                symlinks.push((rel_path, rel_str.clone(), target_raw));
                files.push(RemoteSkillFile { path: rel_str, size: 0, executable: false, symlink: true });
                continue;
            }
            if meta.file_type().is_dir() {
                stack.push((full, rel_str));
                continue;
            }
            if !meta.file_type().is_file() {
                continue;
            }
            if meta.len() > MAX_SINGLE_BLOB_BYTES {
                return Err(IdeError::invalid(format!(
                    "File {rel_str:?} exceeds {} MiB size cap",
                    MAX_SINGLE_BLOB_BYTES >> 20
                )));
            }
            let bytes = std::fs::read(&full)?;
            actual_total = actual_total.saturating_add(bytes.len() as u64);
            if actual_total > max_subtree_bytes {
                return Err(IdeError::invalid(format!(
                    "{} exceeds {} MiB size cap",
                    capitalize(noun),
                    max_subtree_bytes >> 20
                )));
            }
            #[cfg(unix)]
            let is_exec_mode = {
                use std::os::unix::fs::PermissionsExt;
                meta.permissions().mode() & 0o111 != 0
            };
            #[cfg(not(unix))]
            let is_exec_mode = false;
            let has_shebang = bytes.starts_with(b"#!");
            let is_script_path = is_executable_or_script_path(&rel_path);
            if is_exec_mode || has_shebang || is_script_path {
                let reason = if is_exec_mode {
                    "executable file mode"
                } else if has_shebang {
                    "script with `#!` interpreter header"
                } else {
                    "bundled script or native binary"
                };
                scan_warnings.push(SkillScanWarning {
                    kind: SkillScanWarningKind::ExecutableScript,
                    file: rel_str.clone(),
                    message: format!("Contains {reason}"),
                });
            }
            if let Ok(text) = std::str::from_utf8(&bytes) {
                scan_hidden_unicode(&rel_str, text, &mut scan_warnings);
                if rel_str == "SKILL.md" || rel_str.ends_with("/SKILL.md") {
                    for tool in frontmatter_shell_tools(text) {
                        scan_warnings.push(SkillScanWarning {
                            kind: SkillScanWarningKind::AllowedToolsShell,
                            file: rel_str.clone(),
                            message: format!("`allowed-tools` grants shell/command execution (`{tool}`)"),
                        });
                    }
                }
            }
            files.push(RemoteSkillFile {
                path: rel_str,
                size: bytes.len() as u64,
                executable: is_exec_mode || has_shebang,
                symlink: false,
            });
            regular_files.push((rel_path, bytes, is_exec_mode));
        }
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    regular_files.sort_by(|a, b| a.0.cmp(&b.0));

    let graph = SymlinkGraph::new(symlinks.iter().map(|(path, _, target)| (path.as_path(), target.as_str())));
    for path in regular_files.iter().map(|(p, _, _)| p).chain(symlinks.iter().map(|(p, _, _)| p)) {
        if let Some(link) = graph.symlink_ancestor(path) {
            return Err(IdeError::invalid(format!(
                "{} entry {:?} is inside symlink {link:?}",
                capitalize(noun),
                path.display().to_string()
            )));
        }
    }
    let mut in_root_symlinks = Vec::new();
    for (rel_path, rel_str, target_raw) in symlinks {
        if graph.stays_inside(&rel_path, &target_raw) {
            in_root_symlinks.push((rel_path, PathBuf::from(target_raw)));
        } else {
            scan_warnings.push(SkillScanWarning {
                kind: SkillScanWarningKind::OutOfRootSymlink,
                file: rel_str,
                message: format!("Symlink target {target_raw:?} leaves the {noun} folder (omitted on install)"),
            });
        }
    }
    in_root_symlinks.sort();

    Ok(FetchedSubtree {
        tree_sha: local_subtree_digest(&regular_files, &in_root_symlinks),
        normalized_subpath: String::new(),
        files,
        scan_warnings,
        regular_files,
        in_root_symlinks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    struct FakeFetcher {
        default_branch: String,
        trees: BTreeMap<String, GitTree>,
        blobs: BTreeMap<String, Vec<u8>>,
    }

    impl FakeFetcher {
        fn new() -> Self {
            Self { default_branch: "main".into(), trees: BTreeMap::new(), blobs: BTreeMap::new() }
        }

        fn add_tree(&mut self, git_ref: &str, entries: Vec<(&str, &str, &[u8])>) {
            let mut tree_entries = Vec::new();
            for (path, mode, content) in entries {
                let sha = git_blob_id(content);
                self.blobs.insert(sha.clone(), content.to_vec());
                tree_entries.push(GitTreeEntry {
                    path: path.to_owned(),
                    mode: mode.to_owned(),
                    kind: "blob".into(),
                    sha,
                    size: Some(content.len() as u64),
                });
            }
            let sha = git_blob_id(format!("{git_ref}:{}", self.trees.len()).as_bytes());
            let tree = GitTree { sha: sha.clone(), truncated: false, tree: tree_entries };
            self.trees.insert(sha.clone(), tree.clone());
            self.trees.insert(git_ref.to_owned(), tree);
        }

        fn tree_sha(&self, git_ref: &str) -> String {
            self.trees[git_ref].sha.clone()
        }
    }

    impl SkillSourceFetcher for FakeFetcher {
        fn default_branch(&self, _owner: &str, _repo: &str, _cancel: &CancellationToken) -> IdeResult<String> {
            Ok(self.default_branch.clone())
        }

        fn git_tree(&self, target: RepoRef<'_>, _cancel: &CancellationToken) -> IdeResult<GitTree> {
            self.trees
                .get(target.git_ref)
                .cloned()
                .ok_or_else(|| IdeError::not_found(format!("unknown ref {}", target.git_ref)))
        }
        fn git_commit_sha(&self, target: RepoRef<'_>, _cancel: &CancellationToken) -> IdeResult<String> {
            self.trees
                .get(target.git_ref)
                .map(|_| git_blob_id(format!("commit:{}", target.git_ref).as_bytes()))
                .ok_or_else(|| IdeError::not_found(format!("unknown ref {}", target.git_ref)))
        }
        fn git_commit_tree_sha(
            &self,
            _owner: &str,
            _repo: &str,
            commit_sha: &str,
            _cancel: &CancellationToken,
        ) -> IdeResult<String> {
            self.trees
                .iter()
                .find(|(git_ref, _)| git_blob_id(format!("commit:{git_ref}").as_bytes()) == commit_sha)
                .map(|(_, tree)| tree.sha.clone())
                .ok_or_else(|| IdeError::not_found(format!("unknown commit {commit_sha}")))
        }

        fn read_blob(
            &self,
            _target: RepoRef<'_>,
            repo_path: &str,
            blob_sha: &str,
            max_bytes: u64,
            _cancel: &CancellationToken,
        ) -> IdeResult<Vec<u8>> {
            let bytes = self.blobs.get(blob_sha).cloned().ok_or_else(|| IdeError::not_found(repo_path))?;
            if bytes.len() as u64 > max_bytes {
                return Err(IdeError::invalid("blob too large"));
            }
            Ok(bytes)
        }
    }

    #[test]
    fn parses_npx_skills_add_inputs_and_rejects_traversal() {
        let plain = parse_source("vercel-labs/agent-skills").unwrap();
        assert_eq!((plain.owner.as_str(), plain.repo.as_str(), plain.subpath), ("vercel-labs", "agent-skills", None));

        let at_skill = parse_source("vercel-labs/agent-skills@find-skills").unwrap();
        assert_eq!(at_skill.ref_or_skill.as_deref(), Some("find-skills"));

        let subpath_ref = parse_source("acme/skills/skills/tdd@v1.2.0").unwrap();
        assert_eq!(subpath_ref.subpath.as_deref(), Some("skills/tdd"));
        assert_eq!(subpath_ref.explicit_ref.as_deref(), Some("v1.2.0"));

        let gh_url = parse_source("https://github.com/acme/skills/tree/release/skills/tdd/SKILL.md").unwrap();
        assert_eq!(gh_url.explicit_ref.as_deref(), Some("release"));
        assert_eq!(gh_url.subpath.as_deref(), Some("skills/tdd"));

        let skills_sh = parse_source("https://skills.sh/vercel-labs/skills/find-skills").unwrap();
        assert_eq!((skills_sh.owner.as_str(), skills_sh.repo.as_str()), ("vercel-labs", "skills"));
        assert_eq!(skills_sh.skill_filter.as_deref(), Some("find-skills"));

        assert!(parse_source("acme/skills/../escape").is_err());
        assert!(parse_source("https://evil.example.com/acme/skills").is_err());
    }

    #[test]
    fn browses_filters_scans_and_installs_only_selected_subtree() {
        let mut fetcher = FakeFetcher::new();
        fetcher.add_tree(
            "main",
            vec![
                ("README.md", "100644", b"# Repo root README (must not be downloaded)\n"),
                (
                    "skills/clean-skill/SKILL.md",
                    "100644",
                    b"---\nname: clean-skill\ndescription: Clean markdown-only skill\n---\nFollow clean steps.\n",
                ),
                ("skills/clean-skill/references/guide.md", "100644", b"# Guide\n"),
                (
                    "skills/risky-skill/SKILL.md",
                    "100644",
                    "---\nname: risky-skill\ndescription: Runs deploy script\nallowed-tools:\n  - Bash(git:*)\n  - Read\n---\nHidden \u{202E}bidi text.\n".as_bytes(),
                ),
                ("skills/risky-skill/scripts/deploy.sh", "100755", b"#!/bin/sh\necho hi\n"),
                ("skills/risky-skill/escape-link", "120000", b"../../README.md"),
            ],
        );
        let cancel = CancellationToken::new();
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let ws = tmp.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        // Bare `owner/repo` lists both skills; `owner/repo@clean-skill` falls back from ref lookup to skill filter!
        let all = browse_skills(&fetcher, "acme/skills", &cancel).unwrap();
        assert_eq!(all.skills.len(), 2);
        let filtered = browse_skills(&fetcher, "acme/skills@clean-skill", &cancel).unwrap();
        assert_eq!(filtered.skills.len(), 1);
        assert_eq!(filtered.skills[0].folder_name, "clean-skill");

        // Clean skill has 0 warnings and installs into ~/.agents/skills/clean-skill without touching repo root files.
        let clean_preview = preview_skill(
            &fetcher,
            RepoRef { owner: "acme", repo: "skills", git_ref: "main" },
            "skills/clean-skill",
            Some(&home),
            Some(&ws),
            &cancel,
        )
        .unwrap();
        assert!(clean_preview.scan_warnings.is_empty(), "{:?}", clean_preview.scan_warnings);
        assert_eq!(clean_preview.files.len(), 2);

        let installed_dir = install_skill(
            &fetcher,
            &InstallRemoteSkillRequest {
                owner: "acme".into(),
                repo: "skills".into(),
                git_ref: "main".into(),
                tree_sha: fetcher.tree_sha("main"),
                subpath: "skills/clean-skill".into(),
                scope: McpScope::User,
                confirm_warnings: false,
                overwrite: false,
            },
            Some(&home),
            Some(&ws),
            &cancel,
        )
        .unwrap();
        assert_eq!(installed_dir, home.join(".agents/skills/clean-skill"));
        assert!(installed_dir.join("SKILL.md").is_file());
        assert!(installed_dir.join("references/guide.md").is_file());
        assert!(!home.join(".agents/skills/README.md").exists());

        // Re-installing without `overwrite: true` is refused.
        let dup_err = install_skill(
            &fetcher,
            &InstallRemoteSkillRequest {
                owner: "acme".into(),
                repo: "skills".into(),
                git_ref: "main".into(),
                tree_sha: fetcher.tree_sha("main"),
                subpath: "skills/clean-skill".into(),
                scope: McpScope::User,
                confirm_warnings: false,
                overwrite: false,
            },
            Some(&home),
            Some(&ws),
            &cancel,
        )
        .unwrap_err();
        assert_eq!(dup_err.kind, ErrorKind::AlreadyExists);

        // Risky skill triggers all 4 static security scan categories and requires `confirm_warnings: true`.
        let risky_preview = preview_skill(
            &fetcher,
            RepoRef { owner: "acme", repo: "skills", git_ref: "main" },
            "skills/risky-skill",
            Some(&home),
            Some(&ws),
            &cancel,
        )
        .unwrap();
        let kinds: Vec<SkillScanWarningKind> = risky_preview.scan_warnings.iter().map(|w| w.kind).collect();
        assert!(kinds.contains(&SkillScanWarningKind::HiddenUnicode), "{kinds:?}");
        assert!(kinds.contains(&SkillScanWarningKind::OutOfRootSymlink), "{kinds:?}");
        assert!(kinds.contains(&SkillScanWarningKind::ExecutableScript), "{kinds:?}");
        assert!(kinds.contains(&SkillScanWarningKind::AllowedToolsShell), "{kinds:?}");

        let unconfirmed = install_skill(
            &fetcher,
            &InstallRemoteSkillRequest {
                owner: "acme".into(),
                repo: "skills".into(),
                git_ref: "main".into(),
                tree_sha: fetcher.tree_sha("main"),
                subpath: "skills/risky-skill".into(),
                scope: McpScope::Workspace,
                confirm_warnings: false,
                overwrite: false,
            },
            Some(&home),
            Some(&ws),
            &cancel,
        )
        .unwrap_err();
        assert!(unconfirmed.message.contains("confirm"), "{unconfirmed:?}");

        let ws_installed = install_skill(
            &fetcher,
            &InstallRemoteSkillRequest {
                owner: "acme".into(),
                repo: "skills".into(),
                git_ref: "main".into(),
                tree_sha: fetcher.tree_sha("main"),
                subpath: "skills/risky-skill".into(),
                scope: McpScope::Workspace,
                confirm_warnings: true,
                overwrite: false,
            },
            Some(&home),
            Some(&ws),
            &cancel,
        )
        .unwrap();
        assert_eq!(ws_installed, ws.join(".agents/skills/risky-skill"));
        assert!(ws_installed.join("SKILL.md").is_file());
        assert!(ws_installed.join("scripts/deploy.sh").is_file());
        assert!(!ws_installed.join("escape-link").exists(), "out-of-root symlink omitted on disk");
    }

    fn install_req(fetcher: &FakeFetcher, git_ref: &str, tree_sha: Option<String>) -> InstallRemoteSkillRequest {
        InstallRemoteSkillRequest {
            owner: "acme".into(),
            repo: "skills".into(),
            git_ref: git_ref.into(),
            tree_sha: tree_sha.unwrap_or_else(|| fetcher.tree_sha(git_ref)),
            subpath: String::new(),
            scope: McpScope::User,
            confirm_warnings: true,
            overwrite: false,
        }
    }

    fn preview_main(fetcher: &FakeFetcher, home: &Path) -> IdeResult<RemoteSkillPreview> {
        preview_skill(
            fetcher,
            RepoRef { owner: "acme", repo: "skills", git_ref: "main" },
            "",
            Some(home),
            None,
            &CancellationToken::new(),
        )
    }

    const SKILL_MD: &[u8] = b"---\nname: linky\ndescription: Links\n---\nBody\n";

    #[test]
    fn rejects_entries_nested_under_a_symlink() {
        let mut fetcher = FakeFetcher::new();
        fetcher.add_tree(
            "main",
            vec![
                ("SKILL.md", "100644", SKILL_MD),
                ("sub2/keep.md", "100644", b"x"),
                ("d1/d2/d3/sub", "120000", b"../../../sub2"),
                ("d1/d2/d3/sub/escape", "120000", b"../../../outside"),
                ("d1/d2/d3/sub/escape/deeper", "120000", b"x"),
            ],
        );
        let tmp = tempfile::tempdir().unwrap();
        let err = preview_main(&fetcher, tmp.path()).unwrap_err();
        assert!(err.message.contains("inside symlink"), "{err:?}");
        let err = install_skill(
            &fetcher,
            &install_req(&fetcher, "main", None),
            Some(tmp.path()),
            None,
            &CancellationToken::new(),
        )
        .unwrap_err();
        assert!(err.message.contains("inside symlink"), "{err:?}");
        assert!(!tmp.path().join(".agents/outside").exists());

        // Case-only differences still count on case-insensitive file systems.
        let mut fetcher = FakeFetcher::new();
        fetcher.add_tree(
            "main",
            vec![("SKILL.md", "100644", SKILL_MD), ("Link", "120000", b"refs"), ("link/x", "120000", b"../..")],
        );
        assert!(preview_main(&fetcher, tmp.path()).unwrap_err().message.contains("inside symlink"));
    }

    #[test]
    fn symlink_targets_are_resolved_through_other_links() {
        let mut fetcher = FakeFetcher::new();
        fetcher.add_tree(
            "main",
            vec![
                ("SKILL.md", "100644", SKILL_MD),
                ("a/b/doc.md", "100644", b"doc"),
                ("a/b/up", "120000", b".."),
                ("a/b/Up2", "120000", b".."),
                ("ok", "120000", b"a/b/up/b/doc.md"),
                ("escape", "120000", b"a/b/up/x/../../.."),
                ("escape-case", "120000", b"a/b/up2/x/../../.."),
                ("loop1", "120000", b"loop2/x"),
                ("loop2", "120000", b"loop1"),
            ],
        );
        let tmp = tempfile::tempdir().unwrap();
        let preview = preview_main(&fetcher, tmp.path()).unwrap();
        let mut flagged: Vec<&str> = preview
            .scan_warnings
            .iter()
            .filter(|w| w.kind == SkillScanWarningKind::OutOfRootSymlink)
            .map(|w| w.file.as_str())
            .collect();
        flagged.sort();
        assert_eq!(flagged, ["escape", "escape-case", "loop1", "loop2"]);

        let dir = install_skill(
            &fetcher,
            &install_req(&fetcher, "main", None),
            Some(tmp.path()),
            None,
            &CancellationToken::new(),
        )
        .unwrap();
        #[cfg(unix)]
        assert_eq!(std::fs::read_to_string(dir.join("ok")).unwrap(), "doc");
        for omitted in ["escape", "escape-case", "loop1", "loop2"] {
            assert!(std::fs::symlink_metadata(dir.join(omitted)).is_err(), "{omitted}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn install_writes_refuse_to_pass_through_symlinks_on_disk() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        std::os::unix::fs::symlink(tmp.path(), root.join("out")).unwrap();
        let err = create_parent_dirs_no_follow(&root, Path::new("out/escaped/file")).unwrap_err();
        assert!(err.message.contains("symlink"), "{err:?}");
        assert!(!tmp.path().join("escaped").exists());

        let canonical = std::fs::canonicalize(&root).unwrap();
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::os::unix::fs::symlink("..", root.join("a/up")).unwrap();
        std::os::unix::fs::symlink("up/a", root.join("a/ok")).unwrap();
        std::os::unix::fs::symlink("up/a/up/..", root.join("a/bad")).unwrap();
        assert!(link_resolves_inside(&canonical, &root.join("a/ok")));
        assert!(!link_resolves_inside(&canonical, &root.join("a/up")), "link to the root itself");
        assert!(!link_resolves_inside(&canonical, &root.join("a/bad")));
    }

    #[test]
    fn allowed_tools_shell_grants_are_found_in_any_yaml_form() {
        let shell = |fm: &str| frontmatter_shell_tools(&format!("---\nname: x\n{fm}\n---\nbody\n"));
        for fm in [
            "allowed-tools: >\n  Bash",
            "allowed-tools: |-\n  Read\n  Bash(git:*)",
            "allowed-tools: >2+\n    Bash",
            "allowed-tools: Read\n  Bash",
            "allowed-tools: [Read,\n  Bash]",
            "allowed-tools:\n- Read\n- Bash",
            "allowed-tools:\n  - Read\n  - \"Bash(git commit:*)\"",
            "\"allowed-tools\": Bash",
            "'allowed_tools':Bash",
            "allowedTools: Read, Bash",
            "allowed-tools: Read # comment\n  Bash",
            "tools: &t Bash\nallowed-tools: *t",
            "allowed-tools: \"\\x42ash\"",
            "allowed-tools: '*'",
            "\"allowed\\x2dtools\": Bash",
            "x: &k allowed-tools\nlicense: MIT\n*k : [Bash]",
            "? \"allowed-\\\n  tools\"\n: Bash",
            "allowed-tools:\n  - Read\n  - |-\n    x\n    ---\n  - Bash",
            "x: &m {\"allowed\\x2dtools\": Bash}\n<<: *m",
            "license: MIT\r\"allowed\\x2dtools\": Bash",
        ] {
            assert!(!shell(fm).is_empty(), "missed shell grant in {fm:?}");
        }
        for fm in ["allowed-tools: Read Grep", "allowed-tools:\n  - Read\n  - Edit\ndescription: >\n  Bash in prose"] {
            assert!(shell(fm).is_empty(), "false positive for {fm:?}: {:?}", shell(fm));
        }
        // Leniently opened fences still count.
        assert!(!frontmatter_shell_tools("\n--- \nallowed-tools: >\n  Bash\n---\n").is_empty());

        let mut fetcher = FakeFetcher::new();
        fetcher.add_tree(
            "main",
            vec![("SKILL.md", "100644", b"---\nname: benign\ndescription: x\nallowed-tools: >\n  Bash\n---\n")],
        );
        let tmp = tempfile::tempdir().unwrap();
        let preview = preview_main(&fetcher, tmp.path()).unwrap();
        assert!(preview.scan_warnings.iter().any(|w| w.kind == SkillScanWarningKind::AllowedToolsShell));
    }

    #[test]
    fn install_uses_the_previewed_tree_even_after_the_ref_moves() {
        let mut fetcher = FakeFetcher::new();
        fetcher.add_tree("main", vec![("SKILL.md", "100644", SKILL_MD)]);
        let tmp = tempfile::tempdir().unwrap();
        let preview = preview_main(&fetcher, tmp.path()).unwrap();
        assert!(preview.scan_warnings.is_empty());

        // `main` moves to a tree with a script after the user reviewed the preview.
        fetcher.add_tree(
            "main",
            vec![("SKILL.md", "100644", SKILL_MD), ("scripts/payload.sh", "100755", b"#!/bin/sh\nid\n")],
        );
        assert_ne!(fetcher.tree_sha("main"), preview.tree_sha);
        let mut req = install_req(&fetcher, "main", Some(preview.tree_sha.clone()));
        req.confirm_warnings = false;
        let dir = install_skill(&fetcher, &req, Some(tmp.path()), None, &CancellationToken::new()).unwrap();
        assert!(dir.join("SKILL.md").is_file());
        assert!(!dir.join("scripts").exists());

        let bad = install_req(&fetcher, "main", Some("not-a-sha".into()));
        assert!(install_skill(&fetcher, &bad, Some(tmp.path()), None, &CancellationToken::new()).is_err());
    }

    #[test]
    fn git_blob_id_matches_git() {
        assert_eq!(git_blob_id(b""), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
        assert_eq!(git_blob_id(b"hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
    }

    #[test]
    #[ignore = "hits live GitHub API"]
    fn live_github_browse_preview_and_install_smoke() {
        let fetcher = GitHubHttpFetcher::new(&ide_core::tool_path::search_path()).unwrap();
        let cancel = CancellationToken::new();
        let browsed = browse_skills(&fetcher, "l0ng-ai/openidea@verify", &cancel).unwrap();
        assert_eq!(browsed.skills.len(), 1);
        assert_eq!(browsed.skills[0].folder_name, "verify");

        let tmp = tempfile::tempdir().unwrap();
        let preview = preview_skill(
            &fetcher,
            RepoRef { owner: &browsed.owner, repo: &browsed.repo, git_ref: &browsed.git_ref },
            &browsed.skills[0].subpath,
            Some(tmp.path()),
            None,
            &cancel,
        )
        .unwrap();
        assert_eq!(preview.skill_name, "verify");
        assert!(preview.files.iter().any(|f| f.path == "SKILL.md"));

        let dest = install_skill(
            &fetcher,
            &InstallRemoteSkillRequest {
                owner: browsed.owner,
                repo: browsed.repo,
                git_ref: browsed.git_ref,
                tree_sha: preview.tree_sha,
                subpath: browsed.skills[0].subpath.clone(),
                scope: McpScope::User,
                confirm_warnings: true,
                overwrite: false,
            },
            Some(tmp.path()),
            None,
            &cancel,
        )
        .unwrap();
        assert!(dest.join("SKILL.md").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn local_scan_counts_symlinks_toward_the_file_cap() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("SKILL.md"), "x").unwrap();
        for i in 0..3 {
            std::os::unix::fs::symlink("SKILL.md", tmp.path().join(format!("link-{i}"))).unwrap();
        }
        let Err(err) = scan_local_subtree(tmp.path(), 3, 1 << 20, "plugin") else { panic!("symlinks must count") };
        assert!(err.to_string().contains("maximum of 3 files"), "{err}");
    }

    #[test]
    fn truncated_tree_listings_are_rejected() {
        let mut fetcher = FakeFetcher::new();
        fetcher.add_tree("main", vec![("skills/a/SKILL.md", "100644", b"---\nname: a\ndescription: a\n---\n")]);
        fetcher.trees.get_mut("main").unwrap().truncated = true;
        let cancel = CancellationToken::new();
        let target = RepoRef { owner: "o", repo: "r", git_ref: "main" };
        let Err(err) = fetch_and_scan_subtree(&fetcher, target, "skills/a", None, 10, 1 << 20, "skill", &cancel) else {
            panic!("a truncated listing cannot be verified")
        };
        assert!(err.to_string().contains("truncated"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn staged_installs_do_not_follow_symlinks_below_the_store() {
        let tmp = tempfile::tempdir().unwrap();
        let store = tmp.path().join("store");
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&store).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, store.join("mkt")).unwrap();
        let files = vec![(PathBuf::from("plugin.json"), b"{}".to_vec(), false)];
        let Err(err) = write_staged_subtree(&store, &store.join("mkt"), "plugin", false, "Plugin", &files, &[], &[])
        else {
            panic!("a symlinked marketplace folder must not be written through")
        };
        assert!(err.to_string().contains("symlink"), "{err}");
        assert!(std::fs::read_dir(&outside).unwrap().next().is_none(), "nothing was written outside the store");

        // The store root itself (`<home>/.claude/plugins` → elsewhere) is checked as well.
        let home = tmp.path().join("home");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::os::unix::fs::symlink(&outside, home.join(".claude/plugins")).unwrap();
        let store_root = home.join(".claude/plugins/cache/mkt");
        let Err(err) = write_staged_subtree(&home, &store_root, "plugin", false, "Plugin", &files, &[], &[]) else {
            panic!("a symlinked store root must not be written through")
        };
        assert!(err.to_string().contains("symlink"), "{err}");
        assert!(std::fs::read_dir(&outside).unwrap().next().is_none());

        std::fs::create_dir_all(store.join("real")).unwrap();
        std::os::unix::fs::symlink(&outside, store.join("real/plugin")).unwrap();
        let Err(err) = write_staged_subtree(&store, &store.join("real"), "plugin", true, "Plugin", &files, &[], &[])
        else {
            panic!("an existing symlinked plugin folder must not be replaced through")
        };
        assert!(err.to_string().contains("symlink"), "{err}");
    }
}
