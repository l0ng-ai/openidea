//! Environments (`http-client.env.json`, `http-client.private.env.json`) and
//! `{{variable}}` substitution.
//!
//! ```json
//! { "$shared": { "version": "v1" }, "dev": { "host": "localhost:8080" } }
//! ```
//!
//! Lookup order for `{{name}}` with an environment selected: `run` overrides,
//! the private environment, the public environment, private `$shared`, public
//! `$shared`, `client.global`, file variables (`@name = …`), `request.variables`,
//! then dynamic variables. Without one: `run` overrides, `client.global`, file
//! variables, private `$shared`, public `$shared`, `request.variables`, then
//! dynamic variables. `{{var}}` inside an override value is resolved without the
//! override layer.
//! Dynamic variables (`$uuid` / `$random.uuid`, `$timestamp`, `$isoTimestamp`,
//! `$randomInt` / `$random.integer`, `$random.integer(from, to)`, `$random.float`,
//! `$random.float(from, to)`, `$random.alphabetic(length)`, `$random.alphanumeric(length)`,
//! `$random.hexadecimal(length)`, `$random.email`) are cached only for requests with pre-request
//! scripts. `$env.NAME` is a variable of the operating system. `$auth.token("id")` is an access
//! token (`$auth.idToken("id")`: an ID token) fetched beforehand ([`crate::auth`]).

use ide_core::{IdeError, IdeResult, IpcPath};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};
use std::rc::Rc;

pub const PUBLIC_FILE: &str = "http-client.env.json";
pub const PRIVATE_FILE: &str = "http-client.private.env.json";
const SHARED: &str = "$shared";

type EnvMap = BTreeMap<String, BTreeMap<String, String>>;

/// The environment object of the private file that .
const SSL_CONFIGURATION: &str = "SSLConfiguration";

/// The environment object whose `Auth` holds the configurations of `$auth.token`.
const SECURITY: &str = "Security";

/// The fields of auth configurations, by environment and id.
type AuthMap = BTreeMap<String, BTreeMap<String, serde_json::Map<String, serde_json::Value>>>;

/// One parsed environment file.
#[derive(Default)]
struct EnvFile {
    variables: EnvMap,
    /// `SSLConfiguration.verifyHostCertificate` per environment, where it is written.
    verify_certificate: BTreeMap<String, bool>,
    auth: AuthMap,
}

/// Bounding roots and optional explicit source directory for HTTP Client environment lookup.
#[derive(Debug, Default, Clone, Copy)]
pub struct EnvSearch<'a> {
    /// Open project root (also the fallback for scratch files when the scratch mount has no env files).
    pub project_root: Option<&'a Path>,
    /// Scratch or attached content-root mount containing the request file, if any.
    pub mount_root: Option<&'a Path>,
    /// Explicitly selected environment directory (must lie on the file's search path).
    pub env_dir: Option<&'a Path>,
}

/// One directory along a request file's ancestor chain that holds `http-client.env.json`
/// and/or `http-client.private.env.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HttpEnvironmentSource {
    /// Directory containing this source's environment file(s).
    pub dir: IpcPath,
    /// Path relative to the containing mount or project root (e.g. `requests/orders/http-client.env.json`).
    pub label: String,
    /// Environment names (excluding `$shared`) from this directory alone, sorted.
    pub environments: Vec<String>,
    /// Parse or read error for this directory's environment file(s), if any.
    pub error: Option<String>,
}

/// The environment files that apply to a request file.
#[derive(Debug, Default, Clone)]
pub struct Environments {
    public: EnvMap,
    private: EnvMap,
    /// `SSLConfiguration.verifyHostCertificate` of the private file's environments.
    verify_certificate: BTreeMap<String, bool>,
    public_auth: AuthMap,
    private_auth: AuthMap,
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !out.has_root() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn canonicalize_best_effort(path: &Path) -> PathBuf {
    let norm = lexical_normalize(path);
    let mut cur = norm.as_path();
    let mut tail = Vec::new();
    loop {
        if let Ok(canon) = ide_core::canonicalize(cur) {
            let mut out = canon;
            for part in tail.into_iter().rev() {
                out.push(part);
            }
            return out;
        }
        let Some(name) = cur.file_name() else {
            return norm;
        };
        tail.push(name.to_os_string());
        match cur.parent() {
            Some(p) if !p.as_os_str().is_empty() => cur = p,
            _ => return norm,
        }
    }
}

fn same_dir(a: &Path, b: &Path) -> bool {
    let na = lexical_normalize(a);
    let nb = lexical_normalize(b);
    na == nb || canonicalize_best_effort(&na) == canonicalize_best_effort(&nb)
}

/// Whether `file` (or its parent directory) lies inside `root`.
pub fn contains_file(root: &Path, file: &Path) -> bool {
    ancestors_up_to(Some(file), root).is_some()
}

fn walk_up_to(mut dir: PathBuf, stop: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    loop {
        let done = dir == stop;
        dirs.push(dir.clone());
        if done {
            break;
        }
        match dir.parent() {
            Some(p) => dir = p.to_path_buf(),
            None => break,
        }
    }
    dirs
}

/// Ancestor directories from `file.parent()` up to and including `root`, plus the normalized `root`.
fn ancestors_up_to(file: Option<&Path>, root: &Path) -> Option<(Vec<PathBuf>, PathBuf)> {
    let file_dir = file.and_then(Path::parent)?;
    let norm_dir = lexical_normalize(file_dir);
    let norm_root = lexical_normalize(root);
    if norm_dir.starts_with(&norm_root) {
        return Some((walk_up_to(norm_dir, &norm_root), norm_root));
    }
    let canon_dir = canonicalize_best_effort(&norm_dir);
    let canon_root = canonicalize_best_effort(&norm_root);
    if canon_dir.starts_with(&canon_root) {
        return Some((walk_up_to(canon_dir, &canon_root), canon_root));
    }
    None
}

fn has_public(dir: &Path) -> bool {
    dir.join(PUBLIC_FILE).is_file()
}

fn has_private(dir: &Path) -> bool {
    dir.join(PRIVATE_FILE).is_file()
}

fn has_any(dir: &Path) -> bool {
    has_public(dir) || has_private(dir)
}

fn rel_label(dir: &Path, label_root: &Path, file_name: &str) -> String {
    let rel =
        lexical_normalize(dir).strip_prefix(lexical_normalize(label_root)).ok().map(Path::to_path_buf).or_else(|| {
            canonicalize_best_effort(dir).strip_prefix(canonicalize_best_effort(label_root)).ok().map(Path::to_path_buf)
        });
    let mut parts: Vec<String> = rel
        .as_deref()
        .into_iter()
        .flat_map(Path::components)
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    parts.push(file_name.to_owned());
    parts.join("/")
}

struct CandidateDirs {
    /// Directories to search for environment sources, nearest first.
    dirs: Vec<PathBuf>,
    /// Directories permitted as an explicit `env_dir` target.
    allowed_dirs: Vec<PathBuf>,
    /// Root against which source labels are computed.
    label_root: PathBuf,
    /// True when each directory is a self-contained source (never mixing public/private across dirs).
    isolated_per_dir: bool,
}

fn candidate_dirs(file: Option<&Path>, search: EnvSearch<'_>) -> CandidateDirs {
    if let Some(mount) = search.mount_root
        && let Some((mount_dirs, norm_mount)) = ancestors_up_to(file, mount)
    {
        if mount_dirs.iter().any(|d| has_any(d)) {
            return CandidateDirs {
                allowed_dirs: mount_dirs.clone(),
                dirs: mount_dirs,
                label_root: norm_mount,
                isolated_per_dir: true,
            };
        }
        if let Some(proj) = search.project_root
            && has_any(proj)
        {
            let norm_proj = lexical_normalize(proj);
            let mut allowed_dirs = mount_dirs;
            if !allowed_dirs.iter().any(|d| same_dir(d, &norm_proj)) {
                allowed_dirs.push(norm_proj.clone());
            }
            return CandidateDirs {
                dirs: vec![norm_proj.clone()],
                allowed_dirs,
                label_root: norm_proj,
                isolated_per_dir: true,
            };
        }
        return CandidateDirs {
            allowed_dirs: mount_dirs.clone(),
            dirs: mount_dirs,
            label_root: norm_mount,
            isolated_per_dir: true,
        };
    }

    if let Some(proj) = search.project_root
        && let Some((proj_dirs, norm_proj)) = ancestors_up_to(file, proj)
    {
        let mut pub_count = 0usize;
        let mut priv_count = 0usize;
        let mut first_pub = None;
        let mut first_priv = None;
        for (i, d) in proj_dirs.iter().enumerate() {
            if has_public(d) {
                pub_count += 1;
                first_pub.get_or_insert(i);
            }
            if has_private(d) {
                priv_count += 1;
                first_priv.get_or_insert(i);
            }
        }
        let child_public_parent_private =
            matches!((first_pub, first_priv), (Some(pub_i), Some(priv_i)) if pub_i < priv_i);
        let isolated_per_dir =
            search.env_dir.is_some() || pub_count > 1 || priv_count > 1 || child_public_parent_private;
        return CandidateDirs {
            allowed_dirs: proj_dirs.clone(),
            dirs: proj_dirs,
            label_root: norm_proj,
            isolated_per_dir,
        };
    }

    let file_dir = file.and_then(Path::parent).map(lexical_normalize);
    if let Some(dir) = file_dir {
        if has_any(&dir) {
            return CandidateDirs {
                allowed_dirs: vec![dir.clone()],
                dirs: vec![dir.clone()],
                label_root: dir,
                isolated_per_dir: true,
            };
        }
        if let Some(proj) = search.project_root {
            let norm_proj = lexical_normalize(proj);
            let mut allowed_dirs = vec![dir];
            if !allowed_dirs.iter().any(|d| same_dir(d, &norm_proj)) {
                allowed_dirs.push(norm_proj.clone());
            }
            return CandidateDirs {
                dirs: vec![norm_proj.clone()],
                allowed_dirs,
                label_root: norm_proj,
                isolated_per_dir: true,
            };
        }
        return CandidateDirs {
            allowed_dirs: vec![dir.clone()],
            dirs: vec![dir.clone()],
            label_root: dir,
            isolated_per_dir: true,
        };
    }

    if let Some(proj) = search.project_root {
        let norm_proj = lexical_normalize(proj);
        return CandidateDirs {
            allowed_dirs: vec![norm_proj.clone()],
            dirs: vec![norm_proj.clone()],
            label_root: norm_proj,
            isolated_per_dir: true,
        };
    }

    CandidateDirs { dirs: Vec::new(), allowed_dirs: Vec::new(), label_root: PathBuf::new(), isolated_per_dir: true }
}

/// Folders searched for env files: the request file's folder and its
/// ancestors up to (and including) `root`; `root` itself when the file is outside it.
fn search_dirs(file: Option<&Path>, root: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(mut dir) = file.and_then(Path::parent) {
        loop {
            dirs.push(dir.to_path_buf());
            if root.is_none_or(|r| dir == r || !dir.starts_with(r)) {
                break;
            }
            match dir.parent() {
                Some(p) => dir = p,
                None => break,
            }
        }
    }
    if let Some(r) = root
        && !dirs.iter().any(|d| d == r)
    {
        dirs.push(r.to_path_buf());
    }
    dirs
}

fn parse_env(text: &str) -> IdeResult<EnvFile> {
    use serde_json::value::RawValue;

    let invalid = |e| IdeError::invalid(format!("invalid environment file: {e}"));
    // Editors on Windows (Notepad) save UTF-8 with a byte order mark, which serde_json rejects.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let value: Box<RawValue> = serde_json::from_str(text).map_err(invalid)?;
    let mut out = EnvFile::default();
    if !value.get().starts_with('{') {
        return Ok(out);
    }
    let envs: BTreeMap<String, Box<RawValue>> = serde_json::from_str(value.get()).map_err(invalid)?;
    for (env, vars) in envs {
        if !vars.get().starts_with('{') {
            continue;
        }
        let vars: BTreeMap<String, Box<RawValue>> = serde_json::from_str(vars.get()).map_err(invalid)?;
        let mut map = BTreeMap::new();
        for (k, v) in vars {
            let raw = v.get();
            if k == SSL_CONFIGURATION
                && let Ok(ssl) = serde_json::from_str::<serde_json::Value>(raw)
                && let Some(verify) = ssl.get("verifyHostCertificate").and_then(serde_json::Value::as_bool)
            {
                out.verify_certificate.insert(env.clone(), verify);
            }
            if k == SECURITY
                && let Ok(mut security) = serde_json::from_str::<serde_json::Value>(raw)
                && let Some(serde_json::Value::Object(configurations)) =
                    security.get_mut("Auth").map(serde_json::Value::take)
            {
                let fields = |(id, value)| match value {
                    serde_json::Value::Object(fields) => Some((id, fields)),
                    _ => None,
                };
                out.auth.insert(env.clone(), configurations.into_iter().filter_map(fields).collect());
            }
            let s = match raw.as_bytes().first() {
                Some(b'"') => serde_json::from_str::<String>(raw).map_err(invalid)?,
                // Keep numeric tokens: Value::Number would round decimals and large integers.
                _ if is_variable(raw) => raw.to_owned(),
                // Objects configure SSL and auth; not variables.
                _ => continue,
            };
            map.insert(k, s);
        }
        out.variables.insert(env, map);
    }
    Ok(out)
}

/// Whether `value`, JSON text, is a string, a number or a boolean.
fn is_variable(value: &str) -> bool {
    matches!(value.as_bytes().first(), Some(b'"' | b'-' | b'0'..=b'9' | b't' | b'f'))
}

fn read_in_dir(dir: &Path, name: &str, budget: &crate::budget::Budget) -> IdeResult<EnvFile> {
    let p = dir.join(name);
    if !p.is_file() {
        return Ok(EnvFile::default());
    }
    let bytes = budget.read_limited(&p, ide_vfs::MAX_OPEN_SIZE)?;
    let text = ide_vfs::decode_text(&bytes, None)
        .ok_or_else(|| IdeError::invalid(format!("{}: invalid environment file", p.display())))?;
    budget.check()?;
    parse_env(&text).map_err(|e| IdeError::invalid(format!("{}: {}", p.display(), e.message)))
}

/// The nearest `name` in `dirs`, decoded like the editor opens it (a BOM, UTF-16, or a
/// legacy encoding such as GBK from Notepad's ANSI), so a file that shows fine in the editor
/// is never skipped as unreadable.
fn read_first(dirs: &[PathBuf], name: &str, budget: &crate::budget::Budget) -> IdeResult<EnvFile> {
    for d in dirs {
        if d.join(name).is_file() {
            return read_in_dir(d, name, budget);
        }
    }
    Ok(EnvFile::default())
}

fn resolve_explicit_dir<'a>(allowed: &'a [PathBuf], env_dir: &Path) -> IdeResult<&'a Path> {
    allowed
        .iter()
        .find(|d| same_dir(d, env_dir))
        .map(PathBuf::as_path)
        .ok_or_else(|| IdeError::invalid("selected environment directory is outside this request's search path"))
}

/// Environment sources discovered along the ancestor chain of `file` up to its bounding root,
/// ordered nearest first.
pub fn environment_sources(file: Option<&Path>, search: EnvSearch<'_>) -> Vec<HttpEnvironmentSource> {
    let budget = crate::budget::Budget::default();
    let cand = candidate_dirs(file, EnvSearch { env_dir: None, ..search });
    if !cand.isolated_per_dir {
        let Some(first) = cand.dirs.iter().find(|d| has_any(d)) else {
            return Vec::new();
        };
        let file_name = if has_public(first) { PUBLIC_FILE } else { PRIVATE_FILE };
        let label = rel_label(first, &cand.label_root, file_name);
        return match read_first(&cand.dirs, PUBLIC_FILE, &budget)
            .and_then(|public| Ok(Environments::new(public, read_first(&cand.dirs, PRIVATE_FILE, &budget)?)))
        {
            Ok(envs) => vec![HttpEnvironmentSource {
                dir: first.clone().into(),
                label,
                environments: envs.names(),
                error: None,
            }],
            Err(err) => vec![HttpEnvironmentSource {
                dir: first.clone().into(),
                label,
                environments: Vec::new(),
                error: Some(err.message),
            }],
        };
    }

    cand.dirs
        .iter()
        .filter(|d| has_any(d))
        .map(|d| {
            let file_name = if has_public(d) { PUBLIC_FILE } else { PRIVATE_FILE };
            let label = rel_label(d, &cand.label_root, file_name);
            match Environments::load_in_dir(d, &budget) {
                Ok(envs) => {
                    HttpEnvironmentSource { dir: d.clone().into(), label, environments: envs.names(), error: None }
                }
                Err(err) => HttpEnvironmentSource {
                    dir: d.clone().into(),
                    label,
                    environments: Vec::new(),
                    error: Some(err.message),
                },
            }
        })
        .collect()
}

fn open_or_create_env_file(dir: &Path, name: &str) -> IdeResult<PathBuf> {
    let path = dir.join(name);
    if path.is_file() {
        return Ok(path);
    }
    std::fs::write(&path, "{\n  \"dev\": {\n    \"name\": \"value\"\n  }\n}\n")
        .map_err(|e| IdeError::internal(format!("cannot create {}: {e}", path.display())))?;
    Ok(path)
}

/// The public (or private) environment file that applies to `file`: the nearest existing one,
/// else a new one next to `file` holding a sample environment to fill in.
pub fn environment_file(file: &Path, root: Option<&Path>, private: bool) -> IdeResult<PathBuf> {
    let name = if private { PRIVATE_FILE } else { PUBLIC_FILE };
    if let Some(found) = search_dirs(Some(file), root).into_iter().map(|d| d.join(name)).find(|p| p.is_file()) {
        return Ok(found);
    }
    let dir = file.parent().ok_or_else(|| IdeError::invalid("the request file has no folder"))?;
    open_or_create_env_file(dir, name)
}

/// Mount- and source-aware variant of [`environment_file`].
pub fn environment_file_for(file: &Path, search: EnvSearch<'_>, private: bool) -> IdeResult<PathBuf> {
    let name = if private { PRIVATE_FILE } else { PUBLIC_FILE };
    let cand = candidate_dirs(Some(file), search);
    if let Some(env_dir) = search.env_dir {
        let dir = resolve_explicit_dir(&cand.allowed_dirs, env_dir)?;
        return open_or_create_env_file(dir, name);
    }
    if cand.isolated_per_dir {
        if let Some(dir) = cand.dirs.iter().find(|d| has_any(d)) {
            return open_or_create_env_file(dir, name);
        }
        let dir = file.parent().ok_or_else(|| IdeError::invalid("the request file has no folder"))?;
        return open_or_create_env_file(dir, name);
    }
    if let Some(found) = cand.dirs.iter().map(|d| d.join(name)).find(|p| p.is_file()) {
        return Ok(found);
    }
    let dir = file.parent().ok_or_else(|| IdeError::invalid("the request file has no folder"))?;
    open_or_create_env_file(dir, name)
}

fn variable_definitions_in_dirs(dirs: &[PathBuf], name: &str, env: Option<&str>) -> Vec<ide_core::Location> {
    let mut keys = Vec::new();
    for file_name in [PRIVATE_FILE, PUBLIC_FILE] {
        let Some(path) = dirs.iter().map(|d| d.join(file_name)).find(|p| p.is_file()) else { continue };
        let Ok(text) = ide_vfs::load_text(&path) else { continue };
        let mut found = environment_keys(&text.text, name);
        if env.is_some() {
            // Of a key written twice, a run reads the last one.
            found.reverse();
        }
        for (key_env, range) in found {
            keys.push((key_env, ide_core::Location { path: path.clone().into(), range, uri: None }));
        }
    }
    if let Some(env) = env {
        let used = [env, SHARED].into_iter().find_map(|wanted| keys.iter().position(|(e, _)| e == wanted));
        keys = used.map(|i| keys.swap_remove(i)).into_iter().collect();
    }
    keys.into_iter().map(|(_, location)| location).collect()
}

/// Where `{{name}}` is defined in the environment files that apply to `file`: the key `name`
/// in each environment (and `$shared`) of the nearest private file, then of the nearest public
/// file — the lookup order. With `env`, only the key a request run in that environment reads.
/// Positions are 0-based lines and UTF-16 columns of the key, quotes included.
pub fn variable_definitions(
    file: &Path,
    root: Option<&Path>,
    name: &str,
    env: Option<&str>,
) -> Vec<ide_core::Location> {
    let dirs = search_dirs(Some(file), root);
    variable_definitions_in_dirs(&dirs, name, env)
}

/// Mount- and source-aware variant of [`variable_definitions`].
pub fn variable_definitions_for(
    file: &Path,
    search: EnvSearch<'_>,
    name: &str,
    env: Option<&str>,
) -> Vec<ide_core::Location> {
    let cand = candidate_dirs(Some(file), search);
    if let Some(env_dir) = search.env_dir {
        let Ok(dir) = resolve_explicit_dir(&cand.allowed_dirs, env_dir) else {
            return Vec::new();
        };
        return variable_definitions_in_dirs(&[dir.to_path_buf()], name, env);
    }
    if cand.isolated_per_dir {
        let Some(dir) = cand.dirs.iter().find(|d| has_any(d)) else {
            return Vec::new();
        };
        return variable_definitions_in_dirs(std::slice::from_ref(dir), name, env);
    }
    variable_definitions_in_dirs(&cand.dirs, name, env)
}

/// The environment and range of keys equal to `name` one level inside the top-level object (an
/// environment's variables), found by scanning the JSON text without building a value. Keys whose
/// value is not a variable (an object, an array or null) are left out.
fn environment_keys(text: &str, name: &str) -> Vec<(String, ide_core::Range)> {
    use ide_core::{Pos, Range};
    let mut found = Vec::new();
    let mut env = String::new();
    let (mut line, mut col) = (0u32, 0u32);
    let mut depth = 0usize;
    let mut chars = text.char_indices();
    // Whether a string may be a key: set after `{` or `,`.
    let mut expect_key = false;
    while let Some((from, c)) = chars.next() {
        match c {
            '"' => {
                let start = Pos::new(line, col);
                col += 1;
                let mut closing = None;
                let mut escaped = false;
                for (at, c) in chars.by_ref() {
                    col += c.len_utf16() as u32;
                    if escaped {
                        escaped = false;
                    } else if c == '\\' {
                        escaped = true;
                    } else if c == '"' {
                        closing = Some(at);
                        break;
                    }
                }
                let end = Pos::new(line, col);
                if expect_key
                    && (depth == 1 || depth == 2)
                    && let Some(to) = closing
                    && let Some(value) = text[to + 1..].trim_start().strip_prefix(':')
                    && let Ok(key) = serde_json::from_str::<String>(&text[from..=to])
                {
                    if depth == 1 {
                        env = key;
                    } else if key == name && is_variable(value.trim_start()) {
                        found.push((env.clone(), Range { start, end }));
                    }
                }
                expect_key = false;
                continue;
            }
            '{' | '[' => {
                depth += 1;
                expect_key = c == '{';
            }
            '}' | ']' => depth = depth.saturating_sub(1),
            ',' => expect_key = true,
            ':' => expect_key = false,
            '\n' => {
                line += 1;
                col = 0;
                continue;
            }
            _ => {}
        }
        col += c.len_utf16() as u32;
    }
    found
}

impl Environments {
    /// Only the private file configures TLS: a shared file must not turn a check off for everyone.
    fn new(public: EnvFile, private: EnvFile) -> Self {
        Self {
            public: public.variables,
            private: private.variables,
            verify_certificate: private.verify_certificate,
            public_auth: public.auth,
            private_auth: private.auth,
        }
    }

    /// Whether requests run in `env` check the server's certificate: `verifyHostCertificate` of
    /// the environment, else of `$shared`, else on.
    pub fn verifies_certificate(&self, env: Option<&str>) -> bool {
        env.and_then(|env| self.verify_certificate.get(env))
            .or_else(|| self.verify_certificate.get(SHARED))
            .copied()
            .unwrap_or(true)
    }

    /// The fields of `Security.Auth.<id>`, each looked up like a variable of `env`: a secret can
    /// stay in the private file while the rest is shared. `None` when no file has the configuration.
    pub(crate) fn auth_configuration(
        &self,
        env: Option<&str>,
        id: &str,
    ) -> Option<serde_json::Map<String, serde_json::Value>> {
        let layers = [
            env.and_then(|env| self.private_auth.get(env)),
            env.and_then(|env| self.public_auth.get(env)),
            self.private_auth.get(SHARED),
            self.public_auth.get(SHARED),
        ];
        let mut found = None;
        for fields in layers.into_iter().flatten().filter_map(|configurations| configurations.get(id)) {
            let merged = found.get_or_insert_with(serde_json::Map::new);
            for (name, value) in fields {
                merged.entry(name).or_insert_with(|| value.clone());
            }
        }
        found
    }

    pub fn load(file: Option<&Path>, root: Option<&Path>) -> IdeResult<Self> {
        Self::load_with_budget(file, root, &Default::default())
    }

    pub fn load_for(file: Option<&Path>, search: EnvSearch<'_>) -> IdeResult<Self> {
        Self::load_for_with_budget(file, search, &Default::default())
    }

    pub(crate) fn load_in_dir(dir: &Path, budget: &crate::budget::Budget) -> IdeResult<Self> {
        Ok(Self::new(read_in_dir(dir, PUBLIC_FILE, budget)?, read_in_dir(dir, PRIVATE_FILE, budget)?))
    }

    pub(crate) fn load_with_budget(
        file: Option<&Path>,
        root: Option<&Path>,
        budget: &crate::budget::Budget,
    ) -> IdeResult<Self> {
        let dirs = search_dirs(file, root);
        Ok(Self::new(read_first(&dirs, PUBLIC_FILE, budget)?, read_first(&dirs, PRIVATE_FILE, budget)?))
    }

    pub(crate) fn load_for_with_budget(
        file: Option<&Path>,
        search: EnvSearch<'_>,
        budget: &crate::budget::Budget,
    ) -> IdeResult<Self> {
        let cand = candidate_dirs(file, search);
        if let Some(env_dir) = search.env_dir {
            let dir = resolve_explicit_dir(&cand.allowed_dirs, env_dir)?;
            return Self::load_in_dir(dir, budget);
        }
        if cand.isolated_per_dir {
            let Some(dir) = cand.dirs.iter().find(|d| has_any(d)) else {
                return Ok(Self::default());
            };
            return Self::load_in_dir(dir, budget);
        }
        Ok(Self::new(read_first(&cand.dirs, PUBLIC_FILE, budget)?, read_first(&cand.dirs, PRIVATE_FILE, budget)?))
    }

    pub fn from_json(public: &str, private: &str) -> IdeResult<Self> {
        let p = |s: &str| if s.trim().is_empty() { Ok(EnvFile::default()) } else { parse_env(s) };
        Ok(Self::new(p(public)?, p(private)?))
    }

    /// Environment names (excluding `$shared`), sorted.
    pub fn names(&self) -> Vec<String> {
        let set: BTreeSet<&String> = self.public.keys().chain(self.private.keys()).filter(|k| *k != SHARED).collect();
        set.into_iter().cloned().collect()
    }

    /// Variables of `env` merged in lookup order (first wins).
    pub fn variables(&self, env: Option<&str>) -> HashMap<String, String> {
        let mut out = HashMap::new();
        let mut layer = |m: Option<&BTreeMap<String, String>>| {
            for (k, v) in m.into_iter().flatten() {
                out.entry(k.clone()).or_insert_with(|| v.clone());
            }
        };
        if let Some(env) = env {
            layer(self.private.get(env));
            layer(self.public.get(env));
        }
        layer(self.private.get(SHARED));
        layer(self.public.get(SHARED));
        out
    }
}

fn dynamic(name: &str) -> Option<String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    match name {
        "$uuid" | "$random.uuid" => Some(uuid::Uuid::new_v4().to_string()),
        "$timestamp" => Some(now.as_secs().to_string()),
        "$isoTimestamp" => Some(iso8601(now.as_secs())),
        "$randomInt" | "$random.integer" | "$random.integer()" => Some(random_in(0, 1000)),
        "$random.float" | "$random.float()" => Some(random_float(0.0, 1000.0)),
        // example.com is reserved: mail to it reaches nobody.
        "$random.email" => Some(format!("{}@example.com", random_text(b"abcdefghijklmnopqrstuvwxyz0123456789", 12))),
        _ => name.strip_prefix("$env.").map_or_else(|| random_call(name), os_variable),
    }
}

/// A variable of the operating system, as a process started from the IDE sees it: with those the
/// login shell sets, which an app opened from the Dock lacks. `None` when unset or not UTF-8.
pub(crate) fn os_variable(name: &str) -> Option<String> {
    ide_core::process::host_var_os(name)?.into_string().ok()
}

/// The longest text `$random.alphabetic(length)` and the like generate. Each 10 characters or fewer
/// cost a call to the system's random source, and a pre-request script has 500 ms in all.
const MAX_RANDOM_TEXT: usize = 1 << 16;

/// `$random.<function>(<arguments>)`; `None` for an unknown function or arguments it does not take.
fn random_call(name: &str) -> Option<String> {
    let (function, args) = name.strip_prefix("$random.")?.strip_suffix(')')?.split_once('(')?;
    let text = |alphabet| {
        let len = args.trim().parse().ok()?;
        (1..=MAX_RANDOM_TEXT).contains(&len).then(|| random_text(alphabet, len))
    };
    match function {
        "integer" => {
            let (from, to) = bounds::<i64>(args)?;
            Some(random_in(from, to))
        }
        "float" => {
            let (from, to) = bounds::<f64>(args)?;
            (from.is_finite() && to.is_finite()).then(|| random_float(from, to))
        }
        "alphabetic" => text(b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"),
        "alphanumeric" => text(b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_"),
        "hexadecimal" => text(b"0123456789abcdef"),
        _ => None,
    }
}

/// `from, to` with `from < to`.
fn bounds<T: std::str::FromStr + PartialOrd>(args: &str) -> Option<(T, T)> {
    let (from, to) = args.split_once(',')?;
    let (from, to) = (from.trim().parse().ok()?, to.trim().parse().ok()?);
    (from < to).then_some((from, to))
}

/// 62 random bits: the low 64 bits of a v4 UUID start with two fixed variant bits.
fn random_bits() -> u64 {
    uuid::Uuid::new_v4().as_u128() as u64 & ((1 << 62) - 1)
}

/// `len` characters of `alphabet`, which has at most 64, each equally likely.
fn random_text(alphabet: &[u8], len: usize) -> String {
    std::iter::repeat_with(random_bits)
        .flat_map(|bits| (0..10).map(move |i| (bits >> (6 * i) & 63) as usize))
        .filter_map(|i| alphabet.get(i).map(|&c| char::from(c)))
        .take(len)
        .collect()
}

/// A random number in `[from, to)`. Needs finite `from < to`.
fn random_float(from: f64, to: f64) -> String {
    // 53 bits, the precision of an f64, as a fraction in [0, 1).
    let at = (random_bits() >> 9) as f64 / (1_u64 << 53) as f64;
    // Weighted rather than `from + at * (to - from)`: the span of two finite bounds can overflow.
    // Rounding can reach `to`.
    (from * (1.0 - at) + to * at).clamp(from, to.next_down()).to_string()
}

/// A random integer in `[from, to)`. Needs `from < to`.
fn random_in(from: i64, to: i64) -> String {
    // Bits of two UUIDs, so a span up to 2^64 is covered evenly.
    let bits = u128::from(random_bits()) << 62 | u128::from(random_bits());
    let span = (i128::from(to) - i128::from(from)) as u128;
    (i128::from(from) + (bits % span) as i128).to_string()
}

/// `secs` since the epoch as `YYYY-MM-DDTHH:MM:SSZ` (UTC).
fn iso8601(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil-from-days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

type DynamicCache = Rc<RefCell<HashMap<String, String>>>;

/// Resolves `{{name}}` references. File variables may reference other
/// variables; unresolved names are collected in `missing` and left as written.
pub struct Resolver<'a> {
    /// `(@name=value)` from `run`, closest to the user first. Above every other layer.
    /// Empty for an ordinary request.
    pub overrides: &'a [(String, String)],
    pub file_vars: &'a [(String, String)],
    pub env: Rc<HashMap<String, String>>,
    /// Session variables from `client.global.set`.
    pub globals: &'a HashMap<String, String>,
    /// `request.variables.set` for this request. A script cannot override env,
    /// `$shared`, `client.global`, or file variables.
    pub request_vars: &'a HashMap<String, String>,
    /// An environment is selected: its values override file variables.
    pub env_first: bool,
    /// Plain requests generate a fresh value per occurrence. Scripts share this cache with
    /// `tryGetSubstituted` so the body that is signed is the body that is sent.
    pub dynamic: Option<DynamicCache>,
    /// What `$auth.token("id")` stands for.
    pub auth: Option<&'a crate::AuthTokens>,
    pub(crate) budget: Rc<crate::budget::Budget>,
}

impl Resolver<'_> {
    fn push(&self, out: &mut String, part: &str) {
        if self.budget.charge(part.len()) {
            out.push_str(part);
        }
    }

    fn lookup(&self, name: &str, allow_overrides: bool) -> Option<(&str, bool)> {
        let matches = |(key, _): &&(String, String)| key == name;
        if allow_overrides
            && let Some((_, value)) = self.overrides.iter().take_while(|_| self.budget.active()).find(matches)
        {
            return Some((value, false));
        }
        let file = || self.file_vars.iter().rev().take_while(|_| self.budget.active()).find(matches).map(|(_, v)| v);
        let env = || self.env.get(name);
        let global = || self.globals.get(name);
        let value =
            if self.env_first { env().or_else(global).or_else(file) } else { global().or_else(file).or_else(env) }
                .or_else(|| self.request_vars.get(name))?;
        Some((value, allow_overrides))
    }

    fn cached_dynamic(&self, name: &str) -> Option<String> {
        let Some(cache) = &self.dynamic else { return dynamic(name) };
        if let Some(v) = cache.borrow().get(name).cloned() {
            return Some(v);
        }
        let v = dynamic(name)?;
        cache.borrow_mut().insert(name.to_owned(), v.clone());
        Some(v)
    }

    // Append directly into one output, even across recursive references. Charge
    // each lookup too: a tree of empty values can do exponential work.
    fn substitute_inner(
        &self,
        mut rest: &str,
        depth: u32,
        missing: &mut BTreeSet<String>,
        allow_overrides: bool,
        out: &mut String,
    ) {
        while self.budget.active() {
            let Some((prefix, after)) = rest.split_once("{{") else {
                break;
            };
            let Some((key, tail)) = after.split_once("}}") else {
                break;
            };
            self.push(out, prefix);
            if !self.budget.charge(size_of::<String>() + key.len()) {
                return;
            }
            let name = key.trim();
            if let Some((value, allow)) = self.lookup(name, allow_overrides) {
                if depth < 8 {
                    self.substitute_inner(value, depth + 1, missing, allow, out);
                } else {
                    self.push(out, value);
                }
            } else if let Some(token) = self.auth.and_then(|tokens| tokens.get(name)) {
                self.push(out, token);
            } else if let Some(value) = self.cached_dynamic(name) {
                self.push(out, &value);
            } else {
                missing.insert(name.to_owned());
                self.push(out, &rest[prefix.len()..rest.len() - tail.len()]);
            }
            rest = tail;
        }
        self.push(out, rest);
    }

    pub fn substitute(&self, text: &str, missing: &mut BTreeSet<String>) -> String {
        let mut out = String::new();
        self.substitute_inner(text, 0, missing, true, &mut out);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_reads_a_variable_of_the_operating_system() {
        let path = std::env::var("PATH").unwrap();
        assert_eq!(dynamic("$env.PATH").as_deref(), Some(path.as_str()));
        for unset in ["$env.OPENIDEA_NO_SUCH_VARIABLE", "$env.", "$env", "$env.A=B"] {
            assert_eq!(dynamic(unset), None, "{unset}");
        }
    }

    #[test]
    fn preserves_exact_numeric_environment_tokens() {
        for token in [
            "0",
            "-0",
            "0.0",
            "-0.000",
            "1",
            "-1",
            "9007199254740991",
            "9007199254740992",
            "9007199254740993",
            "9223372036854775807",
            "-9223372036854775808",
            "18446744073709551615",
            "18446744073709551616",
            "123456789012345678901234567890",
            "-123456789012345678901234567890",
            "1.0000000000000000002",
            "-1.0000000000000000002",
            "0.12345678901234567890123456789",
            "-0.0000000000000000000000000001",
            "1e-400",
            "-1e-400",
            "1e400",
            "-1e400",
            "1.2300e+20",
            "1.2300E+020",
        ] {
            let json = format!(r#"{{"dev":{{"value":{token}}}}}"#);
            let envs = Environments::from_json(&json, "").unwrap();
            let vars = envs.variables(Some("dev"));
            assert_eq!(vars["value"], token);
            let empty = HashMap::new();
            let resolver = Resolver {
                overrides: &[],
                file_vars: &[],
                env: Rc::new(vars),
                globals: &empty,
                request_vars: &empty,
                env_first: true,
                dynamic: None,
                auth: None,
                budget: Default::default(),
            };
            let mut missing = BTreeSet::new();
            assert_eq!(resolver.substitute("{\"value\":{{value}}}", &mut missing), format!(r#"{{"value":{token}}}"#));
            assert!(missing.is_empty());
        }
    }

    #[test]
    fn rejects_malformed_numeric_environment_tokens() {
        for token in ["01", "+1", "1.", ".1", "NaN", "Infinity", "--1", "1e", "1e+", "1e--2", "0xFF"] {
            let json = format!(r#"{{"dev":{{"value":{token}}}}}"#);
            assert!(Environments::from_json(&json, "").is_err(), "accepted {token}");
        }
        assert!(Environments::from_json(r#"{"dev":{"ssl":{"invalid":01}}}"#, "").is_err());
    }

    #[test]
    fn reads_numeric_tokens_with_whitespace_and_escaped_names() {
        let envs = Environments::from_json(
            "\u{feff} \n { \"de\\u0076\": \n {\"va\\u006cue\": \t 1.2300E+020, \"value\": 1.0000000000000000002 }} \n",
            "",
        )
        .unwrap();
        assert_eq!(envs.names(), vec!["dev"]);
        assert_eq!(envs.variables(Some("dev"))["value"], "1.0000000000000000002");
    }

    #[test]
    fn exact_environment_parsing_keeps_types_and_precedence() {
        let envs = Environments::from_json(
            r#"{"$shared":{"shared":1.0000000000000000002},"dev":{"v":1,"v":9007199254740993,"enabled":true,"disabled":false,"s":"a\n\"b","null":null,"ssl":{},"arr":[]},"other":42}"#,
            r#"{"dev":{"v":9223372036854775807}}"#,
        ).unwrap();
        let vars = envs.variables(Some("dev"));
        assert_eq!(vars["v"], "9223372036854775807");
        assert_eq!(vars["shared"], "1.0000000000000000002");
        assert_eq!(vars["enabled"], "true");
        assert_eq!(vars["disabled"], "false");
        assert_eq!(vars["s"], "a\n\"b");
        assert!(!vars.contains_key("null"));
        assert!(!vars.contains_key("ssl"));
        assert!(!vars.contains_key("arr"));
        assert_eq!(Environments::from_json("[]", "").unwrap().names(), Vec::<String>::new());
        assert!(Environments::from_json(r#"{"dev":{"v":01}}"#, "").is_err());
    }

    #[test]
    fn finds_variable_keys_in_every_environment_private_first() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("api")).unwrap();
        std::fs::write(
            root.join(PUBLIC_FILE),
            "{\n  \"$shared\": { \"host\": \"shared\" },\n  \"dev\": {\n    \"name\": \"host\",\n    \"host\": \"localhost\",\n    \"ssl\": { \"host\": \"nested\" }\n  },\n  \"prod\": { \"hostname\": \"x\", \"host\": \"example.com\" }\n}\n",
        )
        .unwrap();
        std::fs::write(root.join("api").join(PRIVATE_FILE), "{ \"dev\": { \"😀\": 1, \"host\": \"secret\" } }")
            .unwrap();
        let file = root.join("api").join("requests.http");
        let found = variable_definitions(&file, Some(root), "host", None);
        let at: Vec<_> = found
            .iter()
            .map(|l| {
                (
                    l.path.0.file_name().unwrap().to_string_lossy().into_owned(),
                    l.range.start.line,
                    l.range.start.col,
                    l.range.end.col,
                )
            })
            .collect();
        assert_eq!(
            at,
            vec![
                (PRIVATE_FILE.to_owned(), 0, 20, 26),
                (PUBLIC_FILE.to_owned(), 1, 15, 21),
                (PUBLIC_FILE.to_owned(), 4, 4, 10),
                (PUBLIC_FILE.to_owned(), 7, 29, 35),
            ],
            "values and nested objects are not definitions"
        );
        assert!(variable_definitions(&file, Some(root), "missing", None).is_empty());
    }

    #[test]
    fn finds_the_variable_key_the_selected_environment_reads() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let private = r#"{
            "$shared": { "host": 1, "key": 1 },
            "stage": { "token": 1 },
            "dev": { "token": 1, "ssl": { "x": 1 }, "empty": null }
        }"#;
        let public = r#"{
            "$shared": { "key": 1, "name": 1 },
            "dev": { "host": 1, "token": 1, "ssl": "x", "empty": true },
            "stage": { "token": 1 },
            "prod": { "host": 1, "only": 1 },
            "\u6d4b\u8bd5": {
                "na\u006de": 1
            },
            "twice": {
                "host": 1,
                "host": 2
            }
        }"#;
        std::fs::write(root.join(PRIVATE_FILE), private).unwrap();
        std::fs::write(root.join(PUBLIC_FILE), public).unwrap();
        let file = root.join("requests.http");
        let at = |name: &str, env: &str| {
            let found = variable_definitions(&file, Some(root), name, Some(env));
            found
                .iter()
                .map(|l| (l.path.0.file_name().unwrap().to_string_lossy().into_owned(), l.range.start.line))
                .collect::<Vec<_>>()
        };
        assert_eq!(at("host", "prod"), [(PUBLIC_FILE.to_owned(), 4)]);
        assert_eq!(at("host", "dev"), [(PUBLIC_FILE.to_owned(), 2)], "the environment comes before private $shared");
        assert_eq!(at("host", "stage"), [(PRIVATE_FILE.to_owned(), 1)]);
        assert_eq!(at("token", "dev"), [(PRIVATE_FILE.to_owned(), 3)], "private comes before public");
        assert_eq!(at("key", "prod"), [(PRIVATE_FILE.to_owned(), 1)]);
        assert_eq!(at("only", "dev"), []);
        assert_eq!(at("ssl", "dev"), [(PUBLIC_FILE.to_owned(), 2)], "an object is not a variable");
        assert_eq!(at("empty", "dev"), [(PUBLIC_FILE.to_owned(), 2)], "null is not a variable");
        assert_eq!(at("name", "测试"), [(PUBLIC_FILE.to_owned(), 6)], "keys may be escaped");
        assert_eq!(at("host", "twice"), [(PUBLIC_FILE.to_owned(), 10)], "the last duplicate wins");

        // Half-typed files.
        std::fs::write(root.join(PUBLIC_FILE), r#"{ "prod": { "host": 1 }, "dev": { "测"#).unwrap();
        assert_eq!(at("host", "prod"), [(PUBLIC_FILE.to_owned(), 0)]);
    }

    #[test]
    fn merges_private_public_and_shared() {
        let envs = Environments::from_json(
            r#"{"$shared":{"v":"1","host":"shared"},"dev":{"host":"localhost","port":8080,"ssl":{"x":1}},"prod":{}}"#,
            r#"{"dev":{"token":"secret"},"$shared":{"v":"2"}}"#,
        )
        .unwrap();
        assert_eq!(envs.names(), vec!["dev", "prod"]);
        let vars = envs.variables(Some("dev"));
        assert_eq!(vars["host"], "localhost");
        assert_eq!(vars["port"], "8080");
        assert_eq!(vars["token"], "secret");
        assert_eq!(vars["v"], "2");
        assert!(!vars.contains_key("ssl"));
        assert_eq!(envs.variables(None)["host"], "shared");
    }

    #[test]
    fn the_private_file_turns_certificate_checks_off() {
        let off = r#"{"SSLConfiguration":{"verifyHostCertificate":false},"host":"h"}"#;
        let envs = Environments::from_json("", &format!(r#"{{"dev":{off},"prod":{{}}}}"#)).unwrap();
        assert!(!envs.verifies_certificate(Some("dev")));
        assert!(envs.verifies_certificate(Some("prod")));
        assert!(envs.verifies_certificate(None));
        assert!(!envs.variables(Some("dev")).contains_key("SSLConfiguration"));

        let shared = Environments::from_json(
            "",
            &format!(r#"{{"$shared":{off},"prod":{{"SSLConfiguration":{{"verifyHostCertificate":true}}}}}}"#),
        )
        .unwrap();
        assert!(!shared.verifies_certificate(None));
        assert!(!shared.verifies_certificate(Some("dev")));
        assert!(shared.verifies_certificate(Some("prod")));

        // The public file is committed, so it cannot; neither can a value that is not a boolean.
        let public = Environments::from_json(&format!(r#"{{"dev":{off}}}"#), "").unwrap();
        assert!(public.verifies_certificate(Some("dev")));
        let text =
            Environments::from_json("", r#"{"dev":{"SSLConfiguration":{"verifyHostCertificate":"false"}}}"#).unwrap();
        assert!(text.verifies_certificate(Some("dev")));
    }

    #[test]
    fn substitutes_file_env_and_dynamic_variables() {
        let file_vars =
            vec![("host".to_owned(), "localhost".to_owned()), ("base".to_owned(), "https://{{host}}".to_owned())];
        let env = HashMap::from([("host".to_owned(), "example.com".to_owned())]);
        let empty = HashMap::new();
        let r = Resolver {
            overrides: &[],
            file_vars: &file_vars,
            env: Rc::new(env.clone()),
            globals: &empty,
            request_vars: &empty,
            env_first: true,
            dynamic: None,
            auth: None,
            budget: Default::default(),
        };
        let mut missing = BTreeSet::new();
        // The environment's `host` overrides the file's, also inside a file variable.
        assert_eq!(r.substitute("{{ base }}/a?x={{nope}}", &mut missing), "https://example.com/a?x={{nope}}");
        let file_first = Resolver {
            overrides: &[],
            file_vars: &file_vars,
            env: Rc::new(env),
            globals: &empty,
            request_vars: &empty,
            env_first: false,
            dynamic: None,
            auth: None,
            budget: Default::default(),
        };
        assert_eq!(file_first.substitute("{{base}}", &mut BTreeSet::new()), "https://localhost");
        assert_eq!(missing.into_iter().collect::<Vec<_>>(), vec!["nope"]);
        let mut missing = BTreeSet::new();
        let id = r.substitute("{{$uuid}}", &mut missing);
        assert_eq!(id.len(), 36);
        assert!(missing.is_empty());
        assert_eq!(r.substitute("{{unterminated", &mut missing), "{{unterminated");
    }

    #[test]
    fn globals_resolve_between_env_and_file() {
        let file_vars = vec![("token".to_owned(), "file".to_owned())];
        let env = HashMap::from([("token".to_owned(), "env".to_owned())]);
        let globals = HashMap::from([("token".to_owned(), "global".to_owned())]);
        let request_vars = HashMap::new();
        let with_env = Resolver {
            overrides: &[],
            file_vars: &file_vars,
            env: Rc::new(env.clone()),
            globals: &globals,
            request_vars: &request_vars,
            env_first: true,
            dynamic: None,
            auth: None,
            budget: Default::default(),
        };
        assert_eq!(with_env.substitute("{{token}}", &mut BTreeSet::new()), "env");
        let no_env = Resolver {
            overrides: &[],
            file_vars: &file_vars,
            env: Rc::new(HashMap::new()),
            globals: &globals,
            request_vars: &request_vars,
            env_first: false,
            dynamic: None,
            auth: None,
            budget: Default::default(),
        };
        assert_eq!(no_env.substitute("{{token}}", &mut BTreeSet::new()), "global");
    }

    #[test]
    fn self_reference_terminates() {
        let file_vars = vec![("a".to_owned(), "{{a}}".to_owned())];
        let empty = HashMap::new();
        let r = Resolver {
            overrides: &[],
            file_vars: &file_vars,
            env: Rc::new(HashMap::new()),
            globals: &empty,
            request_vars: &empty,
            env_first: true,
            dynamic: None,
            auth: None,
            budget: Default::default(),
        };
        let mut missing = BTreeSet::new();
        assert_eq!(r.substitute("{{a}}", &mut missing), "{{a}}");
    }

    #[test]
    fn random_integer_with_bounds_stays_in_the_half_open_range() {
        for _ in 0..200 {
            let v: i64 = dynamic("$random.integer(100, 105)").unwrap().parse().unwrap();
            assert!((100..105).contains(&v), "{v}");
            let v: i64 = dynamic("$random.integer( -3 ,-1 )").unwrap().parse().unwrap();
            assert!((-3..-1).contains(&v), "{v}");
        }
        assert_eq!(dynamic("$random.integer(7, 8)").as_deref(), Some("7"));
        let wide = format!("$random.integer({}, {})", i64::MIN, i64::MAX);
        assert!(dynamic(&wide).unwrap().parse::<i64>().is_ok());
        // A power-of-two span reaches both halves (UUID variant bits are fixed).
        let half = format!("$random.integer({}, {})", -(1_i64 << 62), 1_i64 << 62);
        let signs: BTreeSet<bool> = (0..64).map(|_| dynamic(&half).unwrap().starts_with('-')).collect();
        assert_eq!(signs.len(), 2);
        for _ in 0..200 {
            let v: i64 = dynamic("$randomInt").unwrap().parse().unwrap();
            assert!((0..1000).contains(&v), "{v}");
        }
        for bad in [
            "$random.integer(5, 5)",
            "$random.integer(9, 1)",
            "$random.integer(1)",
            "$random.integer(1, 2, 3)",
            "$random.integer(a, 10)",
            "$random.integer(1.5, 10)",
            "$random.integer(1, 10",
            "$random.integer(, 10)",
            "$random.integer(1, 99999999999999999999)",
        ] {
            assert_eq!(dynamic(bad), None, "{bad}");
        }
    }

    #[test]
    fn random_float_stays_in_the_half_open_range() {
        let float = |name: &str| dynamic(name).unwrap().parse::<f64>().unwrap();
        for _ in 0..200 {
            assert!((10.5..20.3).contains(&float("$random.float(10.5, 20.3)")));
            assert!((-3.0..-1.0).contains(&float("$random.float( -3 ,-1 )")));
            assert!((0.0..1000.0).contains(&float("$random.float")));
            assert!((0.0..1000.0).contains(&float("$random.float()")));
            // Adjacent numbers: only `from` is in the range.
            assert_eq!(float(&format!("$random.float(1, {})", 1_f64.next_up())), 1.0);
            // The span is above f64::MAX.
            assert!(float("$random.float(-1.7e308, 1.7e308)").is_finite());
        }
        // The value is written without an exponent, and both halves of the range are reached.
        let halves: BTreeSet<bool> = (0..64).map(|_| float("$random.float(0, 1)") < 0.5).collect();
        assert_eq!(halves.len(), 2);
        assert!(!dynamic("$random.float(1e-20, 2e-20)").unwrap().contains(['e', 'E']));
        for bad in ["(5, 5)", "(9.5, 1)", "(1)", "(1, 2, 3)", "(a, 10)", "(NaN, 1)", "(0, inf)", "(0, 1e999)", "(1, 10"]
        {
            assert_eq!(dynamic(&format!("$random.float{bad}")), None, "{bad}");
        }
    }

    #[test]
    fn random_text_has_the_length_and_characters_of_its_kind() {
        type Kind = (&'static str, usize, fn(char) -> bool);
        let kinds: [Kind; 3] = [
            ("alphabetic", 52, |c| c.is_ascii_alphabetic()),
            ("alphanumeric", 63, |c| c.is_ascii_alphanumeric() || c == '_'),
            ("hexadecimal", 16, |c| matches!(c, '0'..='9' | 'a'..='f')),
        ];
        for (kind, characters, allowed) in kinds {
            let text = |args: &str| dynamic(&format!("$random.{kind}{args}"));
            for len in [1, 9, 10, 11, 64] {
                assert_eq!(text(&format!("({len})")).unwrap().len(), len, "{kind}");
            }
            let long = text("( 20000 )").unwrap();
            assert!(long.chars().all(allowed), "{kind}");
            assert_eq!(long.chars().collect::<BTreeSet<_>>().len(), characters, "{kind}");
            assert_ne!(text("(32)"), text("(32)"), "{kind}");
            assert_eq!(text(&format!("({MAX_RANDOM_TEXT})")).unwrap().len(), MAX_RANDOM_TEXT);
            let too_long = format!("({})", MAX_RANDOM_TEXT + 1);
            for bad in ["", "()", "(0)", "(-1)", "(1.5)", "(a)", "(1, 2)", "(5", "(99999999999999999999)", &too_long] {
                assert_eq!(text(bad), None, "{kind}{bad}");
            }
        }
        assert_eq!(dynamic("$random.unknown(5)"), None);
    }

    #[test]
    fn random_email_is_a_new_address_at_example_com() {
        let email = dynamic("$random.email").unwrap();
        let local = email.strip_suffix("@example.com").unwrap();
        assert_eq!(local.len(), 12);
        assert!(local.chars().all(|c| matches!(c, 'a'..='z' | '0'..='9')), "{email}");
        assert_ne!(dynamic("$random.email").unwrap(), email);
        assert_eq!(dynamic("$random.email(5)"), None);
    }

    #[test]
    fn random_values_are_substituted_and_bad_bounds_are_reported_missing() {
        let empty = HashMap::new();
        let r = Resolver {
            overrides: &[],
            file_vars: &[],
            env: Rc::new(HashMap::new()),
            globals: &empty,
            request_vars: &empty,
            env_first: true,
            dynamic: None,
            auth: None,
            budget: Default::default(),
        };
        let mut missing = BTreeSet::new();
        let page: i64 = r.substitute("{{ $random.integer(1, 3) }}", &mut missing).parse().unwrap();
        assert!((1..3).contains(&page), "{page}");
        assert!(missing.is_empty());
        let body =
            r.substitute(r#"{"id": "{{$random.hexadecimal(8)}}", "price": {{$random.float(1, 2)}}}"#, &mut missing);
        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["id"].as_str().unwrap().len(), 8);
        assert!((1.0..2.0).contains(&body["price"].as_f64().unwrap()), "{body}");
        assert!(missing.is_empty());
        assert_eq!(r.substitute("n={{$random.integer(3, 1)}}", &mut missing), "n={{$random.integer(3, 1)}}");
        assert_eq!(missing.into_iter().collect::<Vec<_>>(), vec!["$random.integer(3, 1)"]);
    }

    #[test]
    fn iso_timestamps() {
        assert_eq!(iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso8601(1_700_000_000), "2023-11-14T22:13:20Z");
    }

    #[test]
    fn rejects_oversized_environment_files() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("a.http");
        std::fs::File::create(tmp.path().join(PUBLIC_FILE)).unwrap().set_len(ide_vfs::MAX_OPEN_SIZE + 1).unwrap();
        let error = Environments::load(Some(&file), Some(tmp.path())).unwrap_err();
        assert!(error.message.contains("too large"), "{}", error.message);
    }

    #[test]
    fn finds_env_files_in_ancestors_up_to_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("api/v1")).unwrap();
        std::fs::write(root.join(PUBLIC_FILE), r#"{"dev":{"host":"root"}}"#).unwrap();
        std::fs::write(root.join("api").join(PRIVATE_FILE), r#"{"dev":{"token":"t"}}"#).unwrap();
        let envs = Environments::load(Some(&root.join("api/v1/a.http")), Some(root)).unwrap();
        let vars = envs.variables(Some("dev"));
        assert_eq!(vars["host"], "root");
        assert_eq!(vars["token"], "t");
        // A scratch file outside the project still sees the project's environments.
        let other = tempfile::tempdir().unwrap();
        let envs = Environments::load(Some(&other.path().join("s.http")), Some(root)).unwrap();
        assert_eq!(envs.names(), vec!["dev"]);
    }

    #[test]
    fn reads_env_files_in_the_encodings_windows_editors_save() {
        let utf16: Vec<u8> = [0xFF, 0xFE]
            .into_iter()
            .chain("{\"dev\":{\"name\":\"测试环境\"}}".encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        // Notepad's "ANSI" on a Chinese system: GBK.
        let gbk: Vec<u8> =
            [&b"{\"dev\":{\"name\":\""[..], &[0xB2, 0xE2, 0xCA, 0xD4, 0xBB, 0xB7, 0xBE, 0xB3], b"\"}}"].concat();
        for bytes in ["\u{feff}{\"dev\":{\"name\":\"测试环境\"}}".as_bytes().to_vec(), utf16, gbk] {
            let tmp = tempfile::tempdir().unwrap();
            std::fs::write(tmp.path().join(PUBLIC_FILE), &bytes).unwrap();
            let envs = Environments::load(Some(&tmp.path().join("a.http")), Some(tmp.path())).unwrap();
            assert_eq!(envs.names(), vec!["dev"]);
            assert_eq!(envs.variables(Some("dev"))["name"], "测试环境");
        }
    }

    #[test]
    fn an_environment_file_is_found_up_the_tree_or_created_next_to_the_request() {
        let tmp = tempfile::tempdir().unwrap();
        let api = tmp.path().join("api");
        std::fs::create_dir_all(&api).unwrap();
        let request = api.join("a.http");
        std::fs::write(tmp.path().join(PUBLIC_FILE), "{}").unwrap();
        assert_eq!(environment_file(&request, Some(tmp.path()), false).unwrap(), tmp.path().join(PUBLIC_FILE));
        let private = environment_file(&request, Some(tmp.path()), true).unwrap();
        assert_eq!(private, api.join(PRIVATE_FILE));
        let envs = Environments::load(Some(&request), Some(tmp.path())).unwrap();
        assert_eq!(envs.names(), vec!["dev"], "the new file is a valid environment file");
    }

    fn layer<'a>(
        file_vars: &'a [(String, String)],
        env: HashMap<String, String>,
        globals: &'a HashMap<String, String>,
        request_vars: &'a HashMap<String, String>,
        env_first: bool,
        dynamic: Rc<RefCell<HashMap<String, String>>>,
    ) -> Resolver<'a> {
        Resolver {
            overrides: &[],
            file_vars,
            env: Rc::new(env),
            globals,
            request_vars,
            env_first,
            dynamic: Some(dynamic),
            auth: None,
            budget: Default::default(),
        }
    }

    #[test]
    fn request_variables_come_after_file_variables_when_an_environment_is_selected() {
        // private env, public env, private $shared and public $shared are already
        // merged into `env` by `Environments::variables` (first wins).
        let file_vars = vec![
            ("only_file".into(), "file".into()),
            ("file_and_request".into(), "file".into()),
            ("global_and_file".into(), "file".into()),
        ];
        let env = HashMap::from([
            ("only_env".into(), "env".into()),
            ("env_and_global".into(), "env".into()),
            ("env_and_request".into(), "env".into()),
        ]);
        let globals = HashMap::from([
            ("env_and_global".into(), "global".into()),
            ("global_and_file".into(), "global".into()),
            ("only_global".into(), "global".into()),
        ]);
        let request_vars = HashMap::from([
            ("only_env".into(), "request".into()),
            ("env_and_request".into(), "request".into()),
            ("only_global".into(), "request".into()),
            ("only_file".into(), "request".into()),
            ("file_and_request".into(), "request".into()),
            ("only_request".into(), "request".into()),
        ]);
        let r = layer(&file_vars, env, &globals, &request_vars, true, Rc::new(RefCell::new(HashMap::new())));
        let got = |name: &str| r.substitute(&format!("{{{{{name}}}}}"), &mut BTreeSet::new());
        assert_eq!(got("only_env"), "env");
        assert_eq!(got("env_and_global"), "env");
        assert_eq!(got("env_and_request"), "env");
        assert_eq!(got("only_global"), "global");
        assert_eq!(got("global_and_file"), "global");
        assert_eq!(got("only_file"), "file");
        assert_eq!(got("file_and_request"), "file");
        assert_eq!(got("only_request"), "request");
    }

    #[test]
    fn without_an_environment_shared_comes_after_file_and_before_request_variables() {
        let file_vars = vec![
            ("only_file".into(), "file".into()),
            ("file_and_shared".into(), "file".into()),
            ("global_and_file".into(), "file".into()),
        ];
        let shared = HashMap::from([
            ("only_shared".into(), "shared".into()),
            ("file_and_shared".into(), "shared".into()),
            ("shared_and_request".into(), "shared".into()),
        ]);
        let globals =
            HashMap::from([("only_global".into(), "global".into()), ("global_and_file".into(), "global".into())]);
        let request_vars = HashMap::from([
            ("only_shared".into(), "request".into()),
            ("shared_and_request".into(), "request".into()),
            ("only_file".into(), "request".into()),
            ("only_request".into(), "request".into()),
            ("only_global".into(), "request".into()),
        ]);
        let r = layer(&file_vars, shared, &globals, &request_vars, false, Rc::new(RefCell::new(HashMap::new())));
        let got = |name: &str| r.substitute(&format!("{{{{{name}}}}}"), &mut BTreeSet::new());
        assert_eq!(got("only_global"), "global");
        assert_eq!(got("global_and_file"), "global");
        assert_eq!(got("only_file"), "file");
        assert_eq!(got("file_and_shared"), "file");
        assert_eq!(got("only_shared"), "shared");
        assert_eq!(got("shared_and_request"), "shared");
        assert_eq!(got("only_request"), "request");
    }

    #[test]
    fn two_uuid_placeholders_in_one_scripted_request_are_equal() {
        let empty = HashMap::new();
        let dynamic = Rc::new(RefCell::new(HashMap::new()));
        let r = layer(&[], HashMap::new(), &empty, &empty, false, Rc::clone(&dynamic));
        let both = r.substitute("{{$uuid}} {{$uuid}} {{$random.uuid}}", &mut BTreeSet::new());
        let mut parts = both.split_whitespace();
        let first = parts.next().unwrap();
        let second = parts.next().unwrap();
        let other = parts.next().unwrap();
        assert_eq!(first, second);
        assert_eq!(first.len(), 36);
        assert_eq!(other.len(), 36);
        assert!(dynamic.borrow().contains_key("$uuid"));
        assert!(dynamic.borrow().contains_key("$random.uuid"));
        assert_eq!(r.substitute("{{$uuid}}", &mut BTreeSet::new()), first);
    }

    #[test]
    fn substituted_body_with_uuid_matches_the_sent_body() {
        let text = "< {% %}\nPOST https://example.com/x\nContent-Type: text/plain\n\nid={{$uuid}}\n";
        let parsed = crate::parse::parse(text).unwrap();
        let raw = parsed.request(0);
        let envs = Environments::default();
        let empty = HashMap::new();
        let dynamic = Rc::new(RefCell::new(HashMap::new()));
        let resolver = layer(&[], envs.variables(None), &empty, &empty, false, Rc::clone(&dynamic));
        let seen = crate::exec::preview_substituted_body(&raw.body, &raw.headers, &resolver, None).unwrap();
        let prepared = crate::exec::prepare_with(
            raw,
            &crate::exec::Substitution {
                budget: Default::default(),
                file_vars: &[],
                envs: &envs,
                env: None,
                globals: &empty,
                base_dir: None,
                request_vars: &empty,
                dynamic: &dynamic,
                overrides: &[],
                auth: None,
            },
        )
        .unwrap();
        assert_eq!(prepared.0.body.unwrap().display(), seen);
        assert!(seen.starts_with("id="), "{seen}");
        assert!(!seen.contains("{{"));
        assert_eq!(seen, format!("id={}", dynamic.borrow()["$uuid"]));
    }

    #[test]
    fn override_wins_over_private_and_public_env_shared_client_global_file_and_request_variables() {
        let envs = Environments::from_json(
            r#"{"$shared":{"host":"public-shared","only_public_shared":"ps"},"dev":{"host":"public","only_public":"public"}}"#,
            r#"{"$shared":{"host":"private-shared","only_private_shared":"prs"},"dev":{"host":"private","only_private":"private"}}"#,
        )
        .unwrap();
        let overrides =
            [("host".to_owned(), "override".to_owned()), ("only_override".to_owned(), "override".to_owned())];
        let file_vars = vec![("host".to_owned(), "file".to_owned()), ("only_file".to_owned(), "file".to_owned())];
        let globals =
            HashMap::from([("host".to_owned(), "global".to_owned()), ("only_global".to_owned(), "global".to_owned())]);
        let request_vars = HashMap::from([
            ("host".to_owned(), "request".to_owned()),
            ("only_request".to_owned(), "request".to_owned()),
        ]);
        let dynamic = Rc::new(RefCell::new(HashMap::new()));
        let resolver = Resolver {
            overrides: &overrides,
            file_vars: &file_vars,
            env: Rc::new(envs.variables(Some("dev"))),
            globals: &globals,
            request_vars: &request_vars,
            env_first: true,
            dynamic: Some(dynamic),
            auth: None,
            budget: Default::default(),
        };
        let mut missing = BTreeSet::new();
        assert_eq!(resolver.substitute("{{host}}", &mut missing), "override");
        assert_eq!(resolver.substitute("{{only_override}}", &mut missing), "override");
        assert_eq!(resolver.substitute("{{only_private}}", &mut missing), "private");
        assert_eq!(resolver.substitute("{{only_public}}", &mut missing), "public");
        assert_eq!(resolver.substitute("{{only_private_shared}}", &mut missing), "prs");
        assert_eq!(resolver.substitute("{{only_public_shared}}", &mut missing), "ps");
        assert_eq!(resolver.substitute("{{only_global}}", &mut missing), "global");
        assert_eq!(resolver.substitute("{{only_file}}", &mut missing), "file");
        assert_eq!(resolver.substitute("{{only_request}}", &mut missing), "request");
        assert!(missing.is_empty());
    }

    #[test]
    fn precedence_unchanged_without_override() {
        let file_vars = vec![
            ("only_file".into(), "file".into()),
            ("file_and_request".into(), "file".into()),
            ("global_and_file".into(), "file".into()),
            ("host".into(), "file".into()),
        ];
        let env = HashMap::from([
            ("only_env".into(), "env".into()),
            ("env_and_global".into(), "env".into()),
            ("host".into(), "env".into()),
        ]);
        let globals = HashMap::from([
            ("only_global".into(), "global".into()),
            ("global_and_file".into(), "global".into()),
            ("env_and_global".into(), "global".into()),
            ("host".into(), "global".into()),
        ]);
        let request_vars = HashMap::from([
            ("only_request".into(), "request".into()),
            ("file_and_request".into(), "request".into()),
            ("host".into(), "request".into()),
        ]);
        let dynamic = Rc::new(RefCell::new(HashMap::new()));
        let with_env = layer(&file_vars, env, &globals, &request_vars, true, Rc::clone(&dynamic));
        assert_eq!(with_env.substitute("{{host}}", &mut BTreeSet::new()), "env");
        assert_eq!(with_env.substitute("{{only_env}}", &mut BTreeSet::new()), "env");
        assert_eq!(with_env.substitute("{{env_and_global}}", &mut BTreeSet::new()), "env");
        assert_eq!(with_env.substitute("{{only_global}}", &mut BTreeSet::new()), "global");
        assert_eq!(with_env.substitute("{{global_and_file}}", &mut BTreeSet::new()), "global");
        assert_eq!(with_env.substitute("{{only_file}}", &mut BTreeSet::new()), "file");
        assert_eq!(with_env.substitute("{{file_and_request}}", &mut BTreeSet::new()), "file");
        assert_eq!(with_env.substitute("{{only_request}}", &mut BTreeSet::new()), "request");
        let no_env = layer(&file_vars, HashMap::new(), &globals, &request_vars, false, dynamic);
        assert_eq!(no_env.substitute("{{host}}", &mut BTreeSet::new()), "global");
        assert_eq!(no_env.substitute("{{only_file}}", &mut BTreeSet::new()), "file");
        assert_eq!(no_env.substitute("{{file_and_request}}", &mut BTreeSet::new()), "file");
        assert_eq!(no_env.substitute("{{only_request}}", &mut BTreeSet::new()), "request");
    }

    #[test]
    fn var_inside_override_value_is_substituted() {
        let overrides = [("host".to_owned(), "{{base}}".to_owned()), ("base".to_owned(), "from-override".to_owned())];
        let env = HashMap::from([("base".to_owned(), "from-env".to_owned())]);
        let empty = HashMap::new();
        let resolver = Resolver {
            overrides: &overrides,
            file_vars: &[],
            env: Rc::new(env),
            globals: &empty,
            request_vars: &empty,
            env_first: true,
            dynamic: None,
            auth: None,
            budget: Default::default(),
        };
        assert_eq!(resolver.substitute("{{host}}", &mut BTreeSet::new()), "from-env");
    }

    #[test]
    fn environment_resolves_from_env_file_while_bodies_handlers_and_script_js_resolve_from_file() {
        let tmp = tempfile::tempdir().unwrap();
        let caller = tmp.path().join("orders.http");
        std::fs::write(&caller, "GET https://example.test/\n").unwrap();
        std::fs::write(tmp.path().join(PUBLIC_FILE), r#"{"dev":{"host":"from-caller"}}"#).unwrap();
        let nested = tmp.path().join("nested");
        std::fs::create_dir(&nested).unwrap();
        std::fs::write(nested.join(PUBLIC_FILE), r#"{"dev":{"host":"from-leaf"}}"#).unwrap();
        std::fs::write(nested.join("body.txt"), "BODY").unwrap();
        std::fs::write(nested.join("sign.js"), "client.log(\"signed\");\n").unwrap();
        std::fs::write(nested.join("handler.js"), "client.log(\"handled\");\n").unwrap();
        let leaf = nested.join("leaf.http");
        let text = "< ./sign.js\nGET https://{{host}}/x\n\n< ./body.txt\n\n> ./handler.js\n";
        std::fs::write(&leaf, text).unwrap();
        let prepared = crate::prepare_run(
            &crate::RunInput {
                text,
                index: 0,
                file: Some(&leaf),
                root: Some(tmp.path()),
                env: Some("dev"),
                overrides: &[],
                env_file: Some(&caller),
                env_mount: None,
                env_dir: None,
                cookies: None,
                auth: None,
            },
            &HashMap::new(),
            &ide_core::CancellationToken::new(),
        )
        .unwrap();
        assert!(prepared.request.url.contains("from-caller"), "{}", prepared.request.url);
        assert!(!prepared.request.url.contains("from-leaf"), "{}", prepared.request.url);
        assert_eq!(prepared.request.body.unwrap().display(), "BODY");
        let logs = prepared.pre_result.expect("pre-request ran").logs;
        assert_eq!(logs, vec!["signed".to_owned()]);
        assert!(matches!(prepared.handlers.last(), Some(crate::parse::Script::File(path)) if path == "./handler.js"));
    }

    #[test]
    fn discovers_nested_mount_sources_nearest_first_skipping_siblings_and_stopping_at_mount_root() {
        let tmp = tempfile::tempdir().unwrap();
        let outer = tmp.path();
        let mount = outer.join("scratches");
        let requests = mount.join("requests");
        let orders = requests.join("orders");
        let billing = requests.join("billing");
        let project = outer.join("project");
        for dir in [&orders, &billing, &project] {
            std::fs::create_dir_all(dir).unwrap();
        }
        // Outside mount (must never be discovered) and sibling (must be skipped).
        std::fs::write(outer.join(PUBLIC_FILE), r#"{"outside":{"host":"outside.test"}}"#).unwrap();
        std::fs::write(billing.join(PUBLIC_FILE), r#"{"billing":{"host":"billing.test"}}"#).unwrap();
        std::fs::write(project.join(PUBLIC_FILE), r#"{"project":{"host":"project.test"}}"#).unwrap();
        std::fs::write(project.join(PRIVATE_FILE), r#"{"dev":{"token":"project-secret"}}"#).unwrap();
        // Inside mount: mount root, requests (public + private), orders (public only).
        std::fs::write(mount.join(PUBLIC_FILE), r#"{"rootOnly":{"host":"root.test"}}"#).unwrap();
        std::fs::write(requests.join(PUBLIC_FILE), r#"{"dev":{"host":"shared.test","sharedOnly":"yes"}}"#).unwrap();
        std::fs::write(requests.join(PRIVATE_FILE), r#"{"dev":{"token":"shared-secret"}}"#).unwrap();
        std::fs::write(orders.join(PUBLIC_FILE), r#"{"dev":{"host":"orders.test"}}"#).unwrap();
        let list = orders.join("list.http");
        std::fs::write(&list, "GET https://{{host}}/orders\n").unwrap();

        let search = EnvSearch { project_root: Some(&project), mount_root: Some(&mount), env_dir: None };
        let sources = environment_sources(Some(&list), search);
        let labels: Vec<&str> = sources.iter().map(|s| s.label.as_str()).collect();
        assert_eq!(
            labels,
            vec!["requests/orders/http-client.env.json", "requests/http-client.env.json", "http-client.env.json"]
        );
        assert_eq!(sources[0].environments, vec!["dev"]);
        assert_eq!(sources[1].environments, vec!["dev"]);
        assert_eq!(sources[2].environments, vec!["rootOnly"]);

        // Default (no choice made): nearest directory only, no private override mixed from `requests` or `project`.
        let default_envs = Environments::load_for(Some(&list), search).unwrap();
        let default_vars = default_envs.variables(Some("dev"));
        assert_eq!(default_vars.get("host").map(String::as_str), Some("orders.test"));
        assert!(!default_vars.contains_key("sharedOnly"));
        assert!(!default_vars.contains_key("token"));

        // Explicit choice (`requests`): public + private from `requests` only, never `orders`.
        let shared_search = EnvSearch { env_dir: Some(&requests), ..search };
        let shared_envs = Environments::load_for(Some(&list), shared_search).unwrap();
        let shared_vars = shared_envs.variables(Some("dev"));
        assert_eq!(shared_vars.get("host").map(String::as_str), Some("shared.test"));
        assert_eq!(shared_vars.get("sharedOnly").map(String::as_str), Some("yes"));
        assert_eq!(shared_vars.get("token").map(String::as_str), Some("shared-secret"));

        // Variable definitions follow the active source without leaking across directories.
        let default_host = variable_definitions_for(&list, search, "host", Some("dev"));
        assert_eq!(default_host.len(), 1);
        assert_eq!(default_host[0].path.0, orders.join(PUBLIC_FILE));
        assert!(variable_definitions_for(&list, search, "token", Some("dev")).is_empty());

        let shared_token = variable_definitions_for(&list, shared_search, "token", Some("dev"));
        assert_eq!(shared_token.len(), 1);
        assert_eq!(shared_token[0].path.0, requests.join(PRIVATE_FILE));

        // Sibling and outside-mount directories are refused as explicit env_dir.
        assert!(Environments::load_for(Some(&list), EnvSearch { env_dir: Some(&billing), ..search }).is_err());
        assert!(Environments::load_for(Some(&list), EnvSearch { env_dir: Some(outer), ..search }).is_err());
        assert!(
            variable_definitions_for(&list, EnvSearch { env_dir: Some(&billing), ..search }, "host", Some("dev"))
                .is_empty()
        );

        // `environment_file_for` targets the selected directory.
        assert_eq!(environment_file_for(&list, shared_search, false).unwrap(), requests.join(PUBLIC_FILE));
        assert_eq!(environment_file_for(&list, shared_search, true).unwrap(), requests.join(PRIVATE_FILE));
        assert_eq!(environment_file_for(&list, search, true).unwrap(), orders.join(PRIVATE_FILE));
    }

    #[test]
    fn never_mixes_public_and_private_across_directories_in_mount() {
        let tmp = tempfile::tempdir().unwrap();
        let mount = tmp.path().join("scratches");
        let requests = mount.join("requests");
        let orders = requests.join("orders");
        std::fs::create_dir_all(&orders).unwrap();
        std::fs::write(requests.join(PRIVATE_FILE), r#"{"dev":{"token":"parent-secret"}}"#).unwrap();
        std::fs::write(orders.join(PUBLIC_FILE), r#"{"dev":{"host":"orders.test"}}"#).unwrap();
        let list = orders.join("list.http");
        std::fs::write(&list, "GET https://{{host}}/orders\n").unwrap();

        let search = EnvSearch { project_root: None, mount_root: Some(&mount), env_dir: None };
        let sources = environment_sources(Some(&list), search);
        let labels: Vec<&str> = sources.iter().map(|s| s.label.as_str()).collect();
        assert_eq!(labels, vec!["requests/orders/http-client.env.json", "requests/http-client.private.env.json"]);

        let orders_vars = Environments::load_for(Some(&list), search).unwrap().variables(Some("dev"));
        assert_eq!(orders_vars.get("host").map(String::as_str), Some("orders.test"));
        assert!(!orders_vars.contains_key("token"));

        let parent_vars = Environments::load_for(Some(&list), EnvSearch { env_dir: Some(&requests), ..search })
            .unwrap()
            .variables(Some("dev"));
        assert_eq!(parent_vars.get("token").map(String::as_str), Some("parent-secret"));
        assert!(!parent_vars.contains_key("host"));
    }

    #[test]
    fn empty_mount_falls_back_to_project_root_while_populated_mount_stays_inside_mount() {
        let tmp = tempfile::tempdir().unwrap();
        let mount = tmp.path().join("scratches");
        let project = tmp.path().join("project");
        let orders = mount.join("requests/orders");
        std::fs::create_dir_all(&orders).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join(PUBLIC_FILE), r#"{"dev":{"host":"project.test"}}"#).unwrap();
        std::fs::write(project.join(PRIVATE_FILE), r#"{"dev":{"token":"project-secret"}}"#).unwrap();
        let list = orders.join("list.http");
        std::fs::write(&list, "GET https://{{host}}/orders\n").unwrap();

        let search = EnvSearch { project_root: Some(&project), mount_root: Some(&mount), env_dir: None };
        let fallback_sources = environment_sources(Some(&list), search);
        assert_eq!(fallback_sources.len(), 1);
        assert_eq!(fallback_sources[0].dir.0, project);
        assert_eq!(Environments::load_for(Some(&list), search).unwrap().variables(Some("dev"))["host"], "project.test");

        // Once the mount itself has an env file, never leave the mount or pull project private overrides.
        std::fs::write(mount.join("requests").join(PUBLIC_FILE), r#"{"dev":{"host":"scratch.test"}}"#).unwrap();
        let mount_sources = environment_sources(Some(&list), search);
        assert_eq!(mount_sources.len(), 1);
        assert_eq!(mount_sources[0].label, "requests/http-client.env.json");
        let vars = Environments::load_for(Some(&list), search).unwrap().variables(Some("dev"));
        assert_eq!(vars.get("host").map(String::as_str), Some("scratch.test"));
        assert!(!vars.contains_key("token"));
    }

    #[test]
    fn invalid_json_in_one_source_does_not_hide_valid_sources_and_dot_dot_cannot_escape_mount() {
        let tmp = tempfile::tempdir().unwrap();
        let mount = tmp.path().join("scratches");
        let requests = mount.join("requests");
        let orders = requests.join("orders");
        std::fs::create_dir_all(&orders).unwrap();
        std::fs::write(orders.join(PUBLIC_FILE), "{ broken").unwrap();
        std::fs::write(requests.join(PUBLIC_FILE), r#"{"dev":{"host":"shared.test"}}"#).unwrap();
        let list = orders.join("list.http");

        let sources =
            environment_sources(Some(&list), EnvSearch { project_root: None, mount_root: Some(&mount), env_dir: None });
        assert_eq!(sources.len(), 2);
        assert!(sources[0].error.is_some());
        assert!(sources[0].environments.is_empty());
        assert!(sources[1].error.is_none());
        assert_eq!(sources[1].environments, vec!["dev"]);

        let escaped = mount.join("requests").join("..").join("..").join("outside.http");
        assert!(!contains_file(&mount, &escaped));
    }
}
