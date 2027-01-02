//! Request parsing, path resolution and handler traits for the built-in server's
//! `/api/file/<path>:<line>[:<column>]` endpoint (matching IntelliJ IDEA's Built-in Server API).
//!
//! Served by [`crate::WebServer`] on the single built-in loopback listener, alongside browser
//! preview files. The user confirms every request in a project window before any file is looked
//! up, except from an origin allowed before in this run, or with this run's token.

use ide_core::IdeResult;
use percent_encoding::percent_decode_str;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;

/// Default starting port of the built-in server (matching IntelliJ IDEA).
pub const DEFAULT_PORT: u16 = 63342;
/// Number of consecutive ports tried when the preferred port is already in use.
pub const PORT_FALLBACK_RANGE: u16 = 20;

/// Common source roots checked before falling back to the project's filename index.
const SOURCE_ROOT_PREFIXES: &[&str] = &[
    "src/main/java",
    "src/test/java",
    "src/main/kotlin",
    "src/test/kotlin",
    "src/main/scala",
    "src/main/groovy",
    "src/main/resources",
    "src/test/resources",
    "src",
    "app",
    "lib",
];

pub(crate) const ANONYMOUS_EXTERNAL_SOURCE: &str = "an external web page";
/// A request that names no origin: a program, or an address typed into a browser.
pub(crate) const LOCAL_SOURCE: &str = "an app on this computer";
/// Carries this run's token ([`crate::WebServer::file_api_token`]).
pub(crate) const TOKEN_HEADER: &str = "x-openidea-token";

/// Parsed `/api/file/...` request (1-based line and column).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileApiRequest {
    pub path: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
}

/// Outcome of an explicit handoff to one plugin in one project window.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UrlOutcome {
    Opened,
    Unhandled,
    Disabled,
    Cancelled,
    TimedOut,
}

/// Callbacks bridging [`crate::WebServer`]'s `/api/file` endpoint to open project windows,
/// the project filename index, and localized confirmation dialogs.
pub trait FileApiHandler: Send + Sync + 'static {
    /// Local roots of currently open projects, focused window first.
    fn open_projects(&self) -> Vec<PathBuf>;

    /// All indexed files in the project at `project_root` whose exact basename is `name`
    /// (backed by `ide_index::ProjectIndex::files_named`).
    fn files_named(&self, project_root: &Path, name: &str) -> Vec<PathBuf>;

    /// Prompts the user in the window holding `project_root` to confirm opening `file`, the path
    /// as `source` asked for it: whether it exists is not known yet.
    fn confirm_untrusted(
        &self,
        project_root: PathBuf,
        source: String,
        file: PathBuf,
        line: Option<u32>,
    ) -> Pin<Box<dyn Future<Output = bool> + Send>>;

    /// Offer a validated HTTPS link. Only an explicit choice in the IDE may dispatch it.
    fn offer_url(&self, url: url::Url) -> Pin<Box<dyn Future<Output = UrlOutcome> + Send>>;

    /// Focuses the window holding `project_root` and opens `file` at 1-based `line` / `column`.
    fn open_file(&self, project_root: PathBuf, file: PathBuf, line: Option<u32>, column: Option<u32>) -> IdeResult<()>;
}

/// Normalizes user-configured port numbers: values below 1024 fall back to [`DEFAULT_PORT`].
pub fn normalize_port(port: u16) -> u16 {
    if port < 1024 { DEFAULT_PORT } else { port }
}

/// Whether `target` (path + optional query) addresses the `/api/file` endpoint.
pub fn is_file_api_target(target: &str) -> bool {
    let path = target.split(['?', '#']).next().unwrap_or("");
    path == "/api/file" || path.starts_with("/api/file/")
}

/// Returns a display label for the untrusted external source if the request appears to originate
/// from a browser or external web page (`Origin`, `Referer`, or cross-site `Sec-Fetch-Site`).
pub fn untrusted_origin(origin: Option<&str>, referer: Option<&str>, sec_fetch_site: Option<&str>) -> Option<String> {
    if let Some(origin) = origin {
        let trimmed = origin.trim();
        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("null") {
            return Some(trimmed.to_owned());
        }
        if trimmed.eq_ignore_ascii_case("null") {
            return Some(ANONYMOUS_EXTERNAL_SOURCE.to_owned());
        }
    }
    if let Some(referer) = referer {
        let trimmed = referer.trim();
        if !trimmed.is_empty() {
            return Some(extract_origin_prefix(trimmed));
        }
    }
    if let Some(fetch_site) = sec_fetch_site {
        let site = fetch_site.trim();
        if site.eq_ignore_ascii_case("cross-site") || site.eq_ignore_ascii_case("same-site") {
            return Some(ANONYMOUS_EXTERNAL_SOURCE.to_owned());
        }
    }
    None
}

fn extract_origin_prefix(url: &str) -> String {
    if let Some(scheme_end) = url.find("://") {
        let rest = &url[scheme_end + 3..];
        let host_end = rest.find('/').unwrap_or(rest.len());
        return url[..scheme_end + 3 + host_end].to_owned();
    }
    url.to_owned()
}

/// Parses an HTTP request target for `/api/file/<path>[:<line>[:<column>]]` or
/// `/api/file?file=<path>&line=<line>&column=<column>`.
///
/// Returns `Ok(None)` for paths outside `/api/file`, `Err(...)` for malformed `/api/file` requests.
pub fn parse_api_file_target(target: &str) -> Result<Option<FileApiRequest>, &'static str> {
    let target = target.split('#').next().unwrap_or(target);
    let (raw_path, raw_query) = match target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (target, None),
    };

    let path_suffix = if let Some(rest) = raw_path.strip_prefix("/api/file/") {
        Some(rest)
    } else if raw_path == "/api/file" {
        Some("")
    } else {
        return Ok(None);
    };

    let mut query_file: Option<String> = None;
    let mut query_line: Option<u32> = None;
    let mut query_col: Option<u32> = None;

    if let Some(query) = raw_query {
        for pair in query.split('&').filter(|s| !s.is_empty()) {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            let decoded_v = percent_decode_str(v).decode_utf8().map_err(|_| "Invalid UTF-8 in query")?;
            match k {
                "file" => query_file = Some(decoded_v.into_owned()),
                "line" => query_line = decoded_v.parse::<u32>().ok().filter(|&n| n > 0),
                "column" | "col" => query_col = decoded_v.parse::<u32>().ok().filter(|&n| n > 0),
                _ => {}
            }
        }
    }

    let raw_spec = match (path_suffix.filter(|s| !s.is_empty()), query_file) {
        (Some(suffix), _) => {
            percent_decode_str(suffix).decode_utf8().map_err(|_| "Invalid UTF-8 in path")?.into_owned()
        }
        (None, Some(file)) => file,
        (None, None) => return Err("Missing file path"),
    };

    let (clean_path, suffix_line, suffix_col) = split_trailing_line_col(&raw_spec);
    let clean_path = clean_path.trim();
    if clean_path.is_empty() {
        return Err("Missing file path");
    }
    if clean_path.contains('\0') {
        return Err("Invalid file path");
    }

    let normalized = clean_path.replace('\\', "/");
    if Path::new(&normalized).components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("Parent directory traversal is not allowed");
    }

    Ok(Some(FileApiRequest { path: normalized, line: suffix_line.or(query_line), column: suffix_col.or(query_col) }))
}

/// Splits trailing `:line` or `:line:column` (1-based positive integers) from `spec`,
/// preserving Windows drive letters like `C:/foo/Bar.java`.
fn split_trailing_line_col(spec: &str) -> (&str, Option<u32>, Option<u32>) {
    let Some((prefix1, last)) = spec.rsplit_once(':') else {
        return (spec, None, None);
    };
    let Ok(n1) = last.parse::<u32>() else {
        return (spec, None, None);
    };
    if n1 == 0 || prefix1.is_empty() || is_windows_drive_prefix(prefix1) {
        return (spec, None, None);
    }
    if let Some((prefix2, prev)) = prefix1.rsplit_once(':')
        && let Ok(n2) = prev.parse::<u32>()
        && n2 > 0
        && !prefix2.is_empty()
        && !is_windows_drive_prefix(prefix2)
    {
        return (prefix2, Some(n2), Some(n1));
    }
    (prefix1, Some(n1), None)
}

fn is_windows_drive_prefix(prefix: &str) -> bool {
    prefix.len() == 1 && prefix.as_bytes()[0].is_ascii_alphabetic()
}

/// Resolves `query` inside the list of currently open project roots (focused project first).
///
/// Supports:
/// - Absolute paths inside an open project root;
/// - Project-relative paths (e.g. `src/main/java/com/example/UserService.java`);
/// - Common source-root prefixes (e.g. `com/example/service/UserService.java`);
/// - Project filename index lookups (`ide_index::ProjectIndex::files_named`) with path-component
///   suffix matching (e.g. multi-module layouts like `<mod>/src/main/java/...`), respecting the
///   project's excludes and `.gitignore`.
pub fn resolve_file_in_projects<F>(projects: &[PathBuf], query: &str, mut files_named: F) -> Option<(PathBuf, PathBuf)>
where
    F: FnMut(&Path, &str) -> Vec<PathBuf>,
{
    let query_path = Path::new(query);
    if query_path.is_absolute() {
        let canon_file = std::fs::canonicalize(query_path).ok()?;
        if !canon_file.is_file() {
            return None;
        }
        for root in projects {
            let Ok(canon_root) = std::fs::canonicalize(root) else { continue };
            if canon_file.starts_with(&canon_root) {
                return Some((root.clone(), canon_file));
            }
        }
        return None;
    }

    let rel_components: Vec<&str> = query.split('/').filter(|s| !s.is_empty()).collect();
    if rel_components.is_empty() {
        return None;
    }
    let rel_path: PathBuf = rel_components.iter().collect();

    // Pass 1: direct root-relative match or common source-root prefix across open projects.
    for root in projects {
        let Ok(canon_root) = std::fs::canonicalize(root) else { continue };
        if let Some(found) = check_within_root(&canon_root, &root.join(&rel_path)) {
            return Some((root.clone(), found));
        }
        for prefix in SOURCE_ROOT_PREFIXES {
            if let Some(found) = check_within_root(&canon_root, &root.join(prefix).join(&rel_path)) {
                return Some((root.clone(), found));
            }
        }
    }

    // Pass 2: project filename index (`files_named`) + component suffix match.
    let target_name = *rel_components.last()?;
    for root in projects {
        let Ok(canon_root) = std::fs::canonicalize(root) else { continue };
        for candidate in files_named(root, target_name) {
            if path_ends_with_components(&candidate, &rel_components)
                && let Some(canon) = check_within_root(&canon_root, &candidate)
            {
                return Some((root.clone(), canon));
            }
        }
    }
    None
}

fn check_within_root(canon_root: &Path, candidate: &Path) -> Option<PathBuf> {
    if !candidate.is_file() {
        return None;
    }
    let canon = std::fs::canonicalize(candidate).ok()?;
    (canon.is_file() && canon.starts_with(canon_root)).then_some(canon)
}

fn path_ends_with_components(path: &Path, suffix: &[&str]) -> bool {
    let parts: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if parts.len() < suffix.len() {
        return false;
    }
    let tail = &parts[parts.len() - suffix.len()..];
    tail.iter().zip(suffix.iter()).all(|(a, b)| a == b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_api_file_targets_with_line_column_and_query() {
        assert_eq!(
            parse_api_file_target("/api/file/com/example/service/UserService.java:123").unwrap(),
            Some(FileApiRequest { path: "com/example/service/UserService.java".into(), line: Some(123), column: None })
        );
        assert_eq!(
            parse_api_file_target("/api/file/src/main.rs:42:7").unwrap(),
            Some(FileApiRequest { path: "src/main.rs".into(), line: Some(42), column: Some(7) })
        );
        assert_eq!(
            parse_api_file_target("/api/file/src/My%20File.java:9").unwrap(),
            Some(FileApiRequest { path: "src/My File.java".into(), line: Some(9), column: None })
        );
        assert_eq!(
            parse_api_file_target("/api/file?file=com/example/App.java&line=15&column=3").unwrap(),
            Some(FileApiRequest { path: "com/example/App.java".into(), line: Some(15), column: Some(3) })
        );
        assert_eq!(
            parse_api_file_target("/api/file/C:/repo/App.java:12").unwrap(),
            Some(FileApiRequest { path: "C:/repo/App.java".into(), line: Some(12), column: None })
        );
        assert_eq!(parse_api_file_target("/other/path").unwrap(), None);
        assert!(parse_api_file_target("/api/file/../secret.txt").is_err());
        assert!(parse_api_file_target("/api/file/").is_err());
    }

    #[test]
    fn resolves_project_relative_source_root_and_indexed_paths() {
        let dir = tempfile::tempdir().unwrap();
        let proj_a = dir.path().join("proj-a");
        let proj_b = dir.path().join("proj-b");
        let file_a = proj_a.join("src/main/java/com/example/service/UserService.java");
        let file_b = proj_b.join("module-order/src/main/java/com/acme/Order.java");
        let unindexed = proj_b.join("excluded-dir/src/main/java/com/acme/Hidden.java");
        std::fs::create_dir_all(file_a.parent().unwrap()).unwrap();
        std::fs::create_dir_all(file_b.parent().unwrap()).unwrap();
        std::fs::create_dir_all(unindexed.parent().unwrap()).unwrap();
        std::fs::write(&file_a, "class UserService {}").unwrap();
        std::fs::write(&file_b, "class Order {}").unwrap();
        std::fs::write(&unindexed, "class Hidden {}").unwrap();

        let projects = vec![proj_a.clone(), proj_b.clone()];
        let index = |root: &Path, name: &str| {
            if root == proj_b && name == "Order.java" { vec![file_b.clone()] } else { Vec::new() }
        };

        let (root_a, found_a) =
            resolve_file_in_projects(&projects, "com/example/service/UserService.java", index).unwrap();
        assert_eq!(root_a, proj_a);
        assert_eq!(found_a, std::fs::canonicalize(&file_a).unwrap());

        // Multi-module file resolved via the project's filename index + suffix match.
        let (root_b, found_b) = resolve_file_in_projects(&projects, "com/acme/Order.java", index).unwrap();
        assert_eq!(root_b, proj_b);
        assert_eq!(found_b, std::fs::canonicalize(&file_b).unwrap());

        // Excluded / unindexed nested file is not found via a filesystem walk.
        assert!(resolve_file_in_projects(&projects, "com/acme/Hidden.java", index).is_none());

        // Outside open projects is rejected even by absolute path.
        let outside = dir.path().join("outside.txt");
        std::fs::write(&outside, "secret").unwrap();
        assert!(resolve_file_in_projects(&projects, &outside.to_string_lossy(), index).is_none());
    }

    #[test]
    fn detects_untrusted_origins() {
        assert_eq!(untrusted_origin(None, None, None), None);
        assert_eq!(untrusted_origin(Some("https://evil.example"), None, None), Some("https://evil.example".into()));
        assert_eq!(
            untrusted_origin(None, Some("https://tracker.internal/issue/1"), None),
            Some("https://tracker.internal".into())
        );
        assert_eq!(untrusted_origin(None, None, Some("cross-site")), Some(ANONYMOUS_EXTERNAL_SOURCE.into()));
        assert_eq!(untrusted_origin(Some("null"), None, None), Some(ANONYMOUS_EXTERNAL_SOURCE.into()));
    }
}
