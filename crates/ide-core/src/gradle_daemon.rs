//! Lifecycle management for Gradle daemons started by OpenIDEA.
//!
//! OpenIDEA gives its own Gradle invocations a dedicated daemon registry directory via
//! `-Dorg.gradle.daemon.registry.base=<dir>` in `GRADLE_OPTS` (one registry base per Gradle
//! installation / user-home key, scoped to this IDE instance). Because user terminals do not
//! inherit that registry base, daemons started in a terminal or by another OpenIDEA instance
//! live in separate registries and are untouched.
//!
//! When the last open project referencing a Gradle installation closes, or when OpenIDEA exits,
//! this module expires only the daemons registered under that IDE-owned registry by removing its
//! `registry.bin` files (or directory). Gradle's `DaemonRegistryUnavailableExpirationStrategy`
//! detects the missing registry on its next periodic check and triggers `GRACEFUL_EXPIRE`: an
//! idle daemon stops immediately, while a daemon that is still running a build finishes its
//! build first and exits once idle. Because retiring is just unlinking small local files (with
//! no child process spawned), closing a project or exiting the IDE never blocks.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

/// System property that overrides Gradle's daemon registry directory (supported since Gradle 1.x).
pub const REGISTRY_BASE_PROPERTY: &str = "org.gradle.daemon.registry.base";

/// Environment variable read by Gradle's launcher scripts (`gradlew`, `gradle`, `gradlew.bat`,
/// `gradle.bat`) and forwarded as JVM options to the Gradle client JVM.
pub const GRADLE_OPTS_ENV: &str = "GRADLE_OPTS";

/// Environment variable also forwarded as JVM options by Gradle's launcher scripts.
pub const JAVA_OPTS_ENV: &str = "JAVA_OPTS";

/// Subdirectory under [`crate::private_temp::dir`] holding IDE-owned Gradle daemon registries.
const TEMP_SUBDIR: &str = "gradle-daemons";

/// Identifies a Gradle installation / daemon pool shared across projects in this IDE instance.
///
/// Two projects with the same resolved installation key share a daemon registry so they can reuse
/// warm daemons while both are open, and that registry is retired only once the last project using
/// it closes.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct GradleInstallationKey {
    /// Canonical distribution / launcher identifier:
    /// - `wrapper:<distributionUrl>` when using a Gradle wrapper with `gradle-wrapper.properties`
    /// - `command:<canonical path or bare command>` otherwise (local installation or PATH `gradle`)
    pub distribution: String,
    /// Canonical `GRADLE_USER_HOME` (or empty if default `~/.gradle`), since daemons with
    /// different user homes do not share caches or default registries.
    pub user_home: String,
}

impl GradleInstallationKey {
    /// Derives the installation key for a Gradle build in `build_dir` invoked via `command` with
    /// `env` (and optional inherited `GRADLE_USER_HOME`).
    pub fn resolve(build_dir: &Path, command: &str, env: &BTreeMap<String, String>) -> Self {
        let user_home = env
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("GRADLE_USER_HOME"))
            .map(|(_, v)| v.trim())
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                crate::process::host_var_os_in(build_dir, "GRADLE_USER_HOME")
                    .filter(|v| !v.to_string_lossy().trim().is_empty())
                    .map(PathBuf::from)
            })
            .map(|p| {
                let abs = if p.is_absolute() { p } else { build_dir.join(p) };
                crate::canonicalize(&abs).unwrap_or(abs).to_string_lossy().into_owned()
            })
            .unwrap_or_default();
        Self::resolve_with_user_home(build_dir, command, user_home)
    }

    pub(crate) fn resolve_with_user_home(build_dir: &Path, command: &str, user_home: String) -> Self {
        let distribution = resolve_distribution_id(build_dir, command);
        Self { distribution, user_home }
    }

    /// Stable, filesystem-safe hash for directory naming (no spaces or special characters so it is
    /// safe in unquoted `GRADLE_OPTS` across POSIX shells and Windows `cmd.exe`).
    pub fn hash_hex(&self) -> String {
        let mut h: u64 = 0xcbf29ce484222325;
        for part in [self.distribution.as_bytes(), self.user_home.as_bytes()] {
            for &b in part.iter().chain(&[0u8]) {
                h ^= u64::from(b);
                h = h.wrapping_mul(0x100000001b3);
            }
        }
        format!("{h:016x}")
    }
}

/// Resolves the distribution identity for `command` invoked in `build_dir`.
fn resolve_distribution_id(build_dir: &Path, command: &str) -> String {
    let cmd_path = Path::new(command);
    let file_name = cmd_path.file_name().and_then(|n| n.to_str()).unwrap_or(command);
    if is_wrapper_name(file_name) {
        let wrapper_dir = cmd_path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(build_dir);
        let wrapper_dir =
            if wrapper_dir.is_absolute() { wrapper_dir.to_path_buf() } else { build_dir.join(wrapper_dir) };
        if let Some(url) =
            read_wrapper_distribution_url(&wrapper_dir).or_else(|| read_wrapper_distribution_url(build_dir))
        {
            return format!("wrapper:{url}");
        }
    }
    let resolved = if cmd_path.is_absolute() {
        crate::canonicalize(cmd_path).unwrap_or_else(|_| cmd_path.to_path_buf())
    } else if cmd_path.components().count() > 1 {
        let joined = build_dir.join(cmd_path);
        crate::canonicalize(&joined).unwrap_or(joined)
    } else {
        cmd_path.to_path_buf()
    };
    format!("command:{}", resolved.to_string_lossy())
}

fn is_wrapper_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("gradlew") || name.eq_ignore_ascii_case("gradlew.bat")
}

/// Reads and normalizes `distributionUrl` from `<dir>/gradle/wrapper/gradle-wrapper.properties`.
fn read_wrapper_distribution_url(dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("gradle/wrapper/gradle-wrapper.properties")).ok()?;
    let url = text.lines().map(str::trim).filter(|line| !line.starts_with('#') && !line.starts_with('!')).find_map(
        |line| {
            let (k, v) = line.split_once('=').or_else(|| line.split_once(':'))?;
            (k.trim() == "distributionUrl").then(|| v.trim())
        },
    )?;
    let normalized = url.replace("\\:", ":").replace("\\\\", "\\");
    (!normalized.is_empty()).then_some(normalized)
}

/// Returns whether `command` invokes Gradle (`gradle`, `gradlew`, `gradle.bat`, `gradlew.bat`).
pub fn is_gradle_command(command: &str) -> bool {
    let name = Path::new(command).file_name().and_then(|n| n.to_str()).unwrap_or(command);
    matches!(name.to_ascii_lowercase().as_str(), "gradle" | "gradle.bat" | "gradlew" | "gradlew.bat")
}

/// Returns true if `value` already configures `org.gradle.daemon.registry.base=<...>`.
pub fn has_registry_base_option(value: &str) -> bool {
    const NEEDLE: &str = "org.gradle.daemon.registry.base=";
    let mut rest = value;
    while let Some(pos) = rest.find(NEEDLE) {
        let prefix = &rest[..pos];
        let is_delim = |c: char| c.is_whitespace() || matches!(c, '"' | '\'');
        let at_boundary = prefix.is_empty()
            || prefix.ends_with(is_delim)
            || prefix.strip_suffix("-D").is_some_and(|before_d| before_d.is_empty() || before_d.ends_with(is_delim));
        if at_boundary {
            return true;
        }
        rest = &rest[pos + NEEDLE.len()..];
    }
    false
}

/// Formats `-Dorg.gradle.daemon.registry.base=<path>` for `GRADLE_OPTS`, quoting or escaping
/// shell metacharacters for the current platform's Gradle launcher (`gradlew` / `gradlew.bat`).
///
/// Returns `None` if `registry_base` contains characters that cannot be safely represented in
/// `GRADLE_OPTS` on the current platform (for example control characters, or `%` / `!` / `"`
/// under Windows `cmd.exe` batch expansion).
pub fn format_registry_base_opt(registry_base: &Path) -> Option<String> {
    let raw = registry_base.to_string_lossy();
    format_registry_base_opt_for(&raw, cfg!(windows))
}

fn format_registry_base_opt_for(raw: &str, windows: bool) -> Option<String> {
    if raw.is_empty() || raw.chars().any(|c| matches!(c, '\0' | '\r' | '\n')) {
        return None;
    }
    if windows {
        let path_str = raw.replace('\\', "/");
        // `gradlew.bat` expands `%GRADLE_OPTS%` directly in `cmd.exe`, where `%`, `!` (delayed
        // expansion), and embedded `"` cannot be reliably escaped inside double quotes.
        if path_str.chars().any(|c| matches!(c, '%' | '!' | '"')) {
            return None;
        }
        let needs_quotes = path_str
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '&' | '|' | '<' | '>' | '^' | '(' | ')' | ';' | ','));
        if needs_quotes {
            Some(format!("\"-D{REGISTRY_BASE_PROPERTY}={path_str}\""))
        } else {
            Some(format!("-D{REGISTRY_BASE_PROPERTY}={path_str}"))
        }
    } else {
        // POSIX `gradlew` parses `$GRADLE_OPTS` via `eval "set -- ..."`. Single quotes neutralize
        // `$`, `` ` ``, `\`, `"`, `;`, `&`, `(`, `)`, globs, and whitespace; `'` escapes as `'\''`.
        let plain_safe =
            raw.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | ':' | '+' | '@'));
        if plain_safe {
            Some(format!("-D{REGISTRY_BASE_PROPERTY}={raw}"))
        } else {
            let escaped = raw.replace('\'', "'\\''");
            Some(format!("'-D{REGISTRY_BASE_PROPERTY}={escaped}'"))
        }
    }
}

/// Appends `-Dorg.gradle.daemon.registry.base=<registry_base>` into `env["GRADLE_OPTS"]` unless
/// the user or project already configured `org.gradle.daemon.registry.base` in `env` or
/// `inherited_gradle_opts`, or the path cannot be safely quoted for `GRADLE_OPTS`.
pub fn inject_gradle_opts(
    env: &mut BTreeMap<String, String>,
    registry_base: &Path,
    inherited_gradle_opts: Option<&str>,
) -> bool {
    let existing_key = env.keys().find(|k| k.eq_ignore_ascii_case(GRADLE_OPTS_ENV)).cloned();
    let current =
        existing_key.as_deref().and_then(|k| env.get(k)).map(String::as_str).or(inherited_gradle_opts).unwrap_or("");
    if has_registry_base_option(current) {
        return false;
    }
    let Some(flag) = format_registry_base_opt(registry_base) else {
        return false;
    };
    let updated = if current.trim().is_empty() { flag } else { format!("{} {flag}", current.trim()) };
    let key = existing_key.unwrap_or_else(|| GRADLE_OPTS_ENV.to_owned());
    env.insert(key, updated);
    true
}

/// Tracks IDE-owned Gradle daemon registries and which open projects reference each installation.
pub struct GradleDaemonManager {
    /// Directory containing this IDE process's daemon registries:
    /// `<private_temp>/gradle-daemons/pid-<pid>`
    root_dir: PathBuf,
    state: Mutex<RegistryState>,
}

#[derive(Default)]
struct RegistryState {
    /// Installation key -> active project roots referencing it + its registry directory path.
    installations: HashMap<GradleInstallationKey, InstallationEntry>,
    /// Project root -> installation keys registered for it.
    projects: HashMap<PathBuf, HashSet<GradleInstallationKey>>,
    /// Generation counter so a reopened project never reuses a registry directory that was
    /// already retired (whose `registry.bin` was removed to stop old daemons).
    generation: u64,
}

struct InstallationEntry {
    registry_dir: PathBuf,
    projects: HashSet<PathBuf>,
    /// True if any Gradle run used this installation without an associated open project
    /// (`project_root == None`), in which case it stays alive until [`GradleDaemonManager::shutdown_all`].
    unscoped_user: bool,
}

impl GradleDaemonManager {
    /// Creates a manager rooted under `base_dir` for the given `instance_id` (typically
    /// `format!("pid-{}", std::process::id())`).
    pub fn new(base_dir: PathBuf, instance_id: &str) -> Self {
        let root_dir = base_dir.join(instance_id);
        Self { root_dir, state: Mutex::new(RegistryState::default()) }
    }

    /// Root directory for this IDE instance's Gradle daemon registries.
    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    /// Registers `project_root` as a user of `key` and returns the IDE-owned daemon registry base
    /// directory to pass via `-Dorg.gradle.daemon.registry.base`.
    ///
    /// If `project_root` is `None` (a build run outside any tracked project), the installation is
    /// still tracked under this instance and will be retired on [`Self::shutdown_all`].
    pub fn register_usage(&self, project_root: Option<&Path>, key: GradleInstallationKey) -> PathBuf {
        let owner = project_root.map(canonical_or_owned);
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let entry = match state.installations.get_mut(&key) {
            Some(existing) => existing,
            None => {
                state.generation += 1;
                let dir = self.root_dir.join(format!("{}-{}", key.hash_hex(), state.generation));
                state.installations.entry(key.clone()).or_insert_with(|| InstallationEntry {
                    registry_dir: dir,
                    projects: HashSet::new(),
                    unscoped_user: false,
                })
            }
        };
        let registry_dir = entry.registry_dir.clone();
        match owner {
            Some(owner) => {
                entry.projects.insert(owner.clone());
                state.projects.entry(owner).or_default().insert(key);
            }
            None => {
                entry.unscoped_user = true;
            }
        }
        registry_dir
    }

    fn try_register_usage(
        &self,
        project_root: Option<&Path>,
        key: GradleInstallationKey,
        validate_dir: impl FnOnce(&Path) -> bool,
    ) -> Option<PathBuf> {
        let owner = project_root.map(canonical_or_owned);
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (registry_dir, new_generation) = match state.installations.get(&key) {
            Some(existing) => (existing.registry_dir.clone(), None),
            None => {
                let next_gen = state.generation + 1;
                (self.root_dir.join(format!("{}-{next_gen}", key.hash_hex())), Some(next_gen))
            }
        };
        if !validate_dir(&registry_dir) {
            return None;
        }
        if let Err(error) = std::fs::create_dir_all(&registry_dir) {
            tracing::warn!(dir = %registry_dir.display(), %error, "cannot create Gradle daemon registry dir");
            return None;
        }
        if let Some(next_gen) = new_generation {
            state.generation = next_gen;
            state.installations.insert(
                key.clone(),
                InstallationEntry {
                    registry_dir: registry_dir.clone(),
                    projects: HashSet::new(),
                    unscoped_user: false,
                },
            );
        }
        let entry = state.installations.get_mut(&key)?;
        match owner {
            Some(owner) => {
                entry.projects.insert(owner.clone());
                state.projects.entry(owner).or_default().insert(key);
            }
            None => {
                entry.unscoped_user = true;
            }
        }
        Some(registry_dir)
    }

    fn has_external_registry_override(
        build_dir: &Path,
        env: &BTreeMap<String, String>,
        inherited_gradle_opts: Option<&str>,
    ) -> bool {
        let env_has = |name: &str| {
            env.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).is_some_and(|(_, v)| has_registry_base_option(v))
        };
        let inherited_java_opts =
            crate::process::host_var_os_in(build_dir, JAVA_OPTS_ENV).map(|v| v.to_string_lossy().into_owned());
        env_has(GRADLE_OPTS_ENV)
            || env_has(JAVA_OPTS_ENV)
            || inherited_gradle_opts.is_some_and(has_registry_base_option)
            || inherited_java_opts.as_deref().is_some_and(has_registry_base_option)
    }

    /// Registers `project_root` as a user of the Gradle installation invoked by `command` in
    /// `build_dir` and returns its created IDE-owned daemon registry directory, without mutating
    /// `GRADLE_OPTS` (for JVM consumers such as JDT LS that pass `-Dorg.gradle.daemon.registry.base`
    /// directly via `--jvm-arg`).
    ///
    /// Returns `None` if `GRADLE_OPTS` / `JAVA_OPTS` already configures
    /// `org.gradle.daemon.registry.base` or the registry directory cannot be created.
    pub fn register_registry_dir(
        &self,
        project_root: Option<&Path>,
        build_dir: &Path,
        command: &str,
        env: &BTreeMap<String, String>,
    ) -> Option<PathBuf> {
        let inherited_opts =
            crate::process::host_var_os_in(build_dir, GRADLE_OPTS_ENV).map(|v| v.to_string_lossy().into_owned());
        if Self::has_external_registry_override(build_dir, env, inherited_opts.as_deref()) {
            return None;
        }
        let key = GradleInstallationKey::resolve(build_dir, command, env);
        self.try_register_usage(project_root, key, |_| true)
    }

    /// Prepares `env` for an IDE-launched Gradle invocation belonging to `project_root` (in
    /// `build_dir`, using `command`), registering ownership and injecting
    /// `-Dorg.gradle.daemon.registry.base=<dir>` into `GRADLE_OPTS`.
    ///
    /// Returns the registry directory that was configured, or `None` if the user/project already
    /// set `org.gradle.daemon.registry.base` explicitly (in `GRADLE_OPTS` or `JAVA_OPTS`), if
    /// the path cannot be safely quoted for `GRADLE_OPTS`, or if the directory cannot be created.
    pub fn prepare_gradle_env(
        &self,
        project_root: Option<&Path>,
        build_dir: &Path,
        command: &str,
        env: &mut BTreeMap<String, String>,
    ) -> Option<PathBuf> {
        let inherited_opts =
            crate::process::host_var_os_in(build_dir, GRADLE_OPTS_ENV).map(|v| v.to_string_lossy().into_owned());
        if Self::has_external_registry_override(build_dir, env, inherited_opts.as_deref()) {
            return None;
        }
        let key = GradleInstallationKey::resolve(build_dir, command, env);
        let registry_dir = self.try_register_usage(project_root, key, |dir| format_registry_base_opt(dir).is_some())?;
        if !inject_gradle_opts(env, &registry_dir, inherited_opts.as_deref()) {
            return None;
        }
        Some(registry_dir)
    }

    /// Marks `project_root` as closed. Any Gradle installation that no remaining open project
    /// references has its IDE-owned daemon registry retired immediately (non-blocking).
    ///
    /// Returns the retired registry directories.
    pub fn project_closed(&self, project_root: &Path) -> Vec<PathBuf> {
        let owner = canonical_or_owned(project_root);
        let retired = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(keys) = state.projects.remove(&owner) else {
                return Vec::new();
            };
            let mut to_retire = Vec::new();
            for key in keys {
                let remove_installation = match state.installations.get_mut(&key) {
                    Some(entry) => {
                        entry.projects.remove(&owner);
                        entry.projects.is_empty() && !entry.unscoped_user
                    }
                    None => false,
                };
                if remove_installation && let Some(entry) = state.installations.remove(&key) {
                    to_retire.push(entry.registry_dir);
                }
            }
            to_retire
        };
        for dir in &retired {
            retire_registry_dir(dir);
        }
        retired
    }

    /// Retires every Gradle daemon registry owned by this IDE instance without blocking.
    ///
    /// Called when OpenIDEA exits (including when windows did not go through `project_closed`).
    /// Returns the retired registry directories.
    pub fn shutdown_all(&self) -> Vec<PathBuf> {
        let retired = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.projects.clear();
            state.installations.drain().map(|(_, entry)| entry.registry_dir).collect::<Vec<_>>()
        };
        for dir in &retired {
            retire_registry_dir(dir);
        }
        // Clean up our empty instance root directory if nothing still holds a lock on it.
        let _ = std::fs::remove_dir_all(&self.root_dir);
        retired
    }

    /// Removes stale `pid-<n>` registry directories left behind by crashed OpenIDEA processes
    /// whose PID is no longer alive. Never touches directories belonging to live OpenIDEA
    /// instances (e.g., another open worktree/window).
    pub fn cleanup_stale_instances(base_dir: &Path, current_pid: u32) {
        let Ok(entries) = std::fs::read_dir(base_dir) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(pid_str) = name.to_str().and_then(|s| s.strip_prefix("pid-")) else {
                continue;
            };
            let Ok(pid) = pid_str.parse::<u32>() else { continue };
            if pid == current_pid || crate::process::process_alive(pid) {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                retire_registry_tree(&path);
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }
}

/// Retires a Gradle daemon registry directory so every daemon registered under it expires
/// gracefully once idle (via Gradle's `DaemonRegistryUnavailableExpirationStrategy`).
///
/// Removing `registry.bin` (and its lock file) inside each `<registry_dir>/<version>/` makes
/// `DaemonDir.getRegistry().canRead()` return `false` on the daemon's periodic check:
/// - Idle daemons receive `GRACEFUL_EXPIRE` -> `requestStop` -> `stopNow`, exiting cleanly.
/// - Busy daemons receive `GRACEFUL_EXPIRE` -> `requestStop` -> `StopRequested`, finishing their
///   current build first and stopping as soon as it completes.
/// - Returns immediately without waiting for any daemon process.
pub fn retire_registry_dir(registry_dir: &Path) {
    if !registry_dir.exists() {
        return;
    }
    retire_registry_tree(registry_dir);
    let _ = std::fs::remove_dir_all(registry_dir);
}

fn retire_registry_tree(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            // Versioned daemon dir (`<registry_base>/<gradle-version>/registry.bin`).
            remove_registry_files(&path);
            retire_registry_tree(&path);
        }
    }
    remove_registry_files(dir);
}

fn remove_registry_files(dir: &Path) {
    for name in ["registry.bin", "registry.bin.lock"] {
        let file = dir.join(name);
        if file.exists()
            && let Err(error) = std::fs::remove_file(&file)
        {
            // On Windows, a daemon momentarily holding a file lock can block unlinking;
            // truncating to 0 bytes still invalidates the registry entry so the daemon's
            // periodic check sees its PID is gone and gracefully expires.
            tracing::debug!(file = %file.display(), %error, "cannot remove Gradle registry file directly");
            if name == "registry.bin" {
                let _ = std::fs::OpenOptions::new().write(true).truncate(true).open(&file);
            }
        }
    }
}

fn canonical_or_owned(path: &Path) -> PathBuf {
    crate::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

static GLOBAL: LazyLock<Option<GradleDaemonManager>> = LazyLock::new(|| {
    let base = match crate::private_temp::dir(TEMP_SUBDIR) {
        Ok(dir) => dir,
        Err(error) => {
            tracing::warn!(%error, "cannot create private temp dir for Gradle daemon registries");
            return None;
        }
    };
    let pid = std::process::id();
    GradleDaemonManager::cleanup_stale_instances(&base, pid);
    Some(GradleDaemonManager::new(base, &format!("pid-{pid}")))
});

/// Returns the process-wide Gradle daemon registry manager, if temp storage is available.
pub fn global() -> Option<&'static GradleDaemonManager> {
    GLOBAL.as_ref()
}

/// Convenience wrapper for [`GradleDaemonManager::register_registry_dir`] on the global manager.
pub fn register_registry_dir(
    project_root: Option<&Path>,
    build_dir: &Path,
    command: &str,
    env: &BTreeMap<String, String>,
) -> Option<PathBuf> {
    global()?.register_registry_dir(project_root, build_dir, command, env)
}

/// Convenience wrapper for [`GradleDaemonManager::prepare_gradle_env`] on the global manager.
pub fn prepare_gradle_env(
    project_root: Option<&Path>,
    build_dir: &Path,
    command: &str,
    env: &mut BTreeMap<String, String>,
) -> Option<PathBuf> {
    global()?.prepare_gradle_env(project_root, build_dir, command, env)
}

/// Convenience wrapper for [`GradleDaemonManager::project_closed`] on the global manager.
pub fn project_closed(project_root: &Path) -> Vec<PathBuf> {
    global().map_or_else(Vec::new, |m| m.project_closed(project_root))
}

/// Convenience wrapper for [`GradleDaemonManager::shutdown_all`] on the global manager.
pub fn shutdown_all() -> Vec<PathBuf> {
    global().map_or_else(Vec::new, GradleDaemonManager::shutdown_all)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_wrapper(dir: &Path, url: &str) {
        std::fs::create_dir_all(dir.join("gradle/wrapper")).unwrap();
        std::fs::write(dir.join("gradle/wrapper/gradle-wrapper.properties"), format!("distributionUrl={url}\n"))
            .unwrap();
    }

    fn simulate_daemon_registry(registry_base: &Path, version: &str) -> PathBuf {
        let ver_dir = registry_base.join(version);
        std::fs::create_dir_all(&ver_dir).unwrap();
        let reg = ver_dir.join("registry.bin");
        std::fs::write(&reg, b"fake-gradle-registry-bytes").unwrap();
        std::fs::write(ver_dir.join("registry.bin.lock"), b"").unwrap();
        reg
    }

    #[test]
    fn wrapper_projects_with_same_distribution_share_installation_key() {
        let tmp = tempfile::tempdir().unwrap();
        let proj_a = tmp.path().join("proj-a");
        let proj_b = tmp.path().join("proj-b");
        write_wrapper(&proj_a, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");
        write_wrapper(&proj_b, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");

        let wrapper_name = if cfg!(windows) { "gradlew.bat" } else { "gradlew" };
        let key_a = GradleInstallationKey::resolve_with_user_home(
            &proj_a,
            &proj_a.join(wrapper_name).to_string_lossy(),
            String::new(),
        );
        let key_b = GradleInstallationKey::resolve_with_user_home(
            &proj_b,
            &proj_b.join(wrapper_name).to_string_lossy(),
            String::new(),
        );
        assert_eq!(key_a, key_b);
        assert_eq!(key_a.distribution, "wrapper:https://services.gradle.org/distributions/gradle-8.10-bin.zip");
    }

    #[test]
    fn different_wrapper_versions_or_user_homes_get_distinct_keys() {
        let tmp = tempfile::tempdir().unwrap();
        let proj_a = tmp.path().join("proj-a");
        let proj_b = tmp.path().join("proj-b");
        write_wrapper(&proj_a, r"https\://services.gradle.org/distributions/gradle-6.3-bin.zip");
        write_wrapper(&proj_b, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");

        let key_a = GradleInstallationKey::resolve_with_user_home(&proj_a, "./gradlew", String::new());
        let key_b = GradleInstallationKey::resolve_with_user_home(&proj_b, "./gradlew", String::new());
        assert_ne!(key_a, key_b);

        let key_a_custom_home =
            GradleInstallationKey::resolve_with_user_home(&proj_a, "./gradlew", "/custom/gradle".into());
        assert_ne!(key_a, key_a_custom_home);
    }

    #[test]
    fn registry_stays_alive_until_last_project_using_installation_closes() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("daemons");
        let proj_a = tmp.path().join("proj-a");
        let proj_b = tmp.path().join("proj-b");
        write_wrapper(&proj_a, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");
        write_wrapper(&proj_b, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");

        let mgr = GradleDaemonManager::new(base, "pid-12345");
        let mut env_a = BTreeMap::new();
        let mut env_b = BTreeMap::new();
        let reg_a = mgr.prepare_gradle_env(Some(&proj_a), &proj_a, "./gradlew", &mut env_a).unwrap();
        let reg_b = mgr.prepare_gradle_env(Some(&proj_b), &proj_b, "./gradlew", &mut env_b).unwrap();
        assert_eq!(reg_a, reg_b, "projects using the same Gradle installation share a registry");

        let registry_file = simulate_daemon_registry(&reg_a, "8.10");
        assert!(registry_file.exists());

        // Closing proj_a must NOT retire the shared registry because proj_b is still open.
        let retired_first = mgr.project_closed(&proj_a);
        assert!(retired_first.is_empty());
        assert!(registry_file.exists(), "shared daemon registry must remain readable while proj_b is open");

        // Closing proj_b is the last project using this installation -> retire the registry.
        let retired_second = mgr.project_closed(&proj_b);
        assert_eq!(retired_second, vec![reg_a.clone()]);
        assert!(!registry_file.exists(), "registry.bin must be removed once the last project closes");
    }

    #[test]
    fn closing_unrelated_project_does_not_retire_other_installations() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("daemons");
        let proj_a = tmp.path().join("proj-a");
        let proj_b = tmp.path().join("proj-b");
        write_wrapper(&proj_a, r"https\://services.gradle.org/distributions/gradle-6.3-bin.zip");
        write_wrapper(&proj_b, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");

        let mgr = GradleDaemonManager::new(base, "pid-12345");
        let mut env_a = BTreeMap::new();
        let mut env_b = BTreeMap::new();
        let reg_a = mgr.prepare_gradle_env(Some(&proj_a), &proj_a, "./gradlew", &mut env_a).unwrap();
        let reg_b = mgr.prepare_gradle_env(Some(&proj_b), &proj_b, "./gradlew", &mut env_b).unwrap();
        assert_ne!(reg_a, reg_b);

        let file_a = simulate_daemon_registry(&reg_a, "6.3");
        let file_b = simulate_daemon_registry(&reg_b, "8.10");

        let retired = mgr.project_closed(&proj_a);
        assert_eq!(retired, vec![reg_a]);
        assert!(!file_a.exists());
        assert!(file_b.exists(), "other installation's daemon registry must remain untouched");
    }

    #[test]
    fn reopening_project_after_close_gets_fresh_registry_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("daemons");
        let proj = tmp.path().join("proj");
        write_wrapper(&proj, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");

        let mgr = GradleDaemonManager::new(base, "pid-12345");
        let mut env1 = BTreeMap::new();
        let reg1 = mgr.prepare_gradle_env(Some(&proj), &proj, "./gradlew", &mut env1).unwrap();
        mgr.project_closed(&proj);

        let mut env2 = BTreeMap::new();
        let reg2 = mgr.prepare_gradle_env(Some(&proj), &proj, "./gradlew", &mut env2).unwrap();
        assert_ne!(reg1, reg2, "reopened project must get a fresh generation registry directory");
        assert!(reg2.is_dir());
    }

    #[test]
    fn shutdown_all_retires_all_tracked_and_untracked_registries() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("daemons");
        let proj = tmp.path().join("proj");
        let loose = tmp.path().join("loose");
        write_wrapper(&proj, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");
        write_wrapper(&loose, r"https\://services.gradle.org/distributions/gradle-7.6-bin.zip");

        let mgr = GradleDaemonManager::new(base.clone(), "pid-12345");
        let mut env1 = BTreeMap::new();
        let mut env2 = BTreeMap::new();
        let reg1 = mgr.prepare_gradle_env(Some(&proj), &proj, "./gradlew", &mut env1).unwrap();
        let reg2 = mgr.prepare_gradle_env(None, &loose, "./gradlew", &mut env2).unwrap();
        let file1 = simulate_daemon_registry(&reg1, "8.10");
        let file2 = simulate_daemon_registry(&reg2, "7.6");

        let retired = mgr.shutdown_all();
        assert_eq!(retired.len(), 2);
        assert!(!file1.exists());
        assert!(!file2.exists());
        assert!(!mgr.root_dir().exists());
    }

    #[test]
    fn injects_registry_base_preserving_existing_gradle_opts_and_respecting_override() {
        let tmp = tempfile::tempdir().unwrap();
        let reg = tmp.path().join("reg-dir");

        // Appends to existing GRADLE_OPTS.
        let mut env = BTreeMap::from([(GRADLE_OPTS_ENV.to_owned(), "-Xmx512m".to_owned())]);
        assert!(inject_gradle_opts(&mut env, &reg, None));
        assert!(env[GRADLE_OPTS_ENV].starts_with("-Xmx512m "));
        assert!(env[GRADLE_OPTS_ENV].contains(&format!("-D{REGISTRY_BASE_PROPERTY}=")));

        // Preserves inherited GRADLE_OPTS when env doesn't set it.
        let mut env = BTreeMap::new();
        assert!(inject_gradle_opts(&mut env, &reg, Some("-Dfile.encoding=UTF-8")));
        assert!(env[GRADLE_OPTS_ENV].starts_with("-Dfile.encoding=UTF-8 "));
        assert!(env[GRADLE_OPTS_ENV].contains(REGISTRY_BASE_PROPERTY));

        // Does not override an explicit user-specified registry base.
        let mut env =
            BTreeMap::from([(GRADLE_OPTS_ENV.to_owned(), format!("-D{REGISTRY_BASE_PROPERTY}=/user/custom"))]);
        let original = env[GRADLE_OPTS_ENV].clone();
        assert!(!inject_gradle_opts(&mut env, &reg, None));
        assert_eq!(env[GRADLE_OPTS_ENV], original);
    }

    #[test]
    fn has_registry_base_option_matches_exact_property_boundary() {
        assert!(has_registry_base_option("-Dorg.gradle.daemon.registry.base=/tmp/reg"));
        assert!(has_registry_base_option("-Xmx1g \"-Dorg.gradle.daemon.registry.base=/tmp/a b\""));
        assert!(has_registry_base_option("'-Dorg.gradle.daemon.registry.base=/tmp/a$b'"));
        assert!(!has_registry_base_option("-Dorg.gradle.daemon.registry.base.extra=/tmp/reg"));
        assert!(!has_registry_base_option("-Dfoo.org.gradle.daemon.registry.base=/tmp/reg"));
    }

    #[test]
    fn prepare_gradle_env_skips_tracking_when_user_explicitly_sets_registry_base() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("daemons");
        let proj = tmp.path().join("proj");
        write_wrapper(&proj, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");

        let mgr = GradleDaemonManager::new(base, "pid-12345");
        let mut env =
            BTreeMap::from([(GRADLE_OPTS_ENV.to_owned(), format!("-D{REGISTRY_BASE_PROPERTY}=/user/own-registry"))]);
        assert!(mgr.prepare_gradle_env(Some(&proj), &proj, "./gradlew", &mut env).is_none());
        assert!(mgr.project_closed(&proj).is_empty());

        let mut java_opts_env =
            BTreeMap::from([(JAVA_OPTS_ENV.to_owned(), format!("-D{REGISTRY_BASE_PROPERTY}=/user/java-opts"))]);
        assert!(mgr.prepare_gradle_env(Some(&proj), &proj, "./gradlew", &mut java_opts_env).is_none());
        assert!(mgr.project_closed(&proj).is_empty());
    }

    #[test]
    fn empty_gradle_user_home_resolves_to_default_not_build_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let proj = tmp.path().join("proj");
        write_wrapper(&proj, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");

        let env = BTreeMap::from([("GRADLE_USER_HOME".to_owned(), "   ".to_owned())]);
        let key = GradleInstallationKey::resolve(&proj, "./gradlew", &env);
        assert!(key.user_home.is_empty(), "blank GRADLE_USER_HOME must resolve to default, got {}", key.user_home);
    }

    #[test]
    fn create_dir_failure_does_not_leak_registration() {
        let tmp = tempfile::tempdir().unwrap();
        let blocker = tmp.path().join("not-a-dir");
        std::fs::write(&blocker, b"file").unwrap();
        let proj = tmp.path().join("proj");
        write_wrapper(&proj, r"https\://services.gradle.org/distributions/gradle-8.10-bin.zip");

        let mgr = GradleDaemonManager::new(blocker, "pid-12345");
        let mut env = BTreeMap::new();
        assert!(mgr.prepare_gradle_env(Some(&proj), &proj, "./gradlew", &mut env).is_none());
        assert!(!env.contains_key(GRADLE_OPTS_ENV));
        assert!(mgr.project_closed(&proj).is_empty());
    }

    #[test]
    fn stale_instance_cleanup_removes_dead_pid_dirs_and_keeps_current_pid() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("daemons");
        let current_pid = std::process::id();
        let live_dir = base.join(format!("pid-{current_pid}"));
        let dead_dir = base.join("pid-99999999");
        let live_reg = simulate_daemon_registry(&live_dir.join("abc-1"), "8.10");
        let dead_reg = simulate_daemon_registry(&dead_dir.join("def-1"), "8.10");

        GradleDaemonManager::cleanup_stale_instances(&base, current_pid);
        assert!(live_reg.exists(), "current live IDE instance's registry must not be touched");
        assert!(!dead_reg.exists(), "dead IDE instance's stale registry must be retired");
        assert!(!dead_dir.exists());
    }

    #[test]
    fn formats_registry_opt_safely_across_posix_and_windows() {
        // POSIX: plain safe path is unquoted; spaces or shell metacharacters are single-quoted.
        assert_eq!(
            format_registry_base_opt_for("/tmp/openidea/pid-1/abc-1", false).as_deref(),
            Some("-Dorg.gradle.daemon.registry.base=/tmp/openidea/pid-1/abc-1"),
        );
        assert_eq!(
            format_registry_base_opt_for("/tmp/a b/$HOME;id's", false).as_deref(),
            Some("'-Dorg.gradle.daemon.registry.base=/tmp/a b/$HOME;id'\\''s'"),
        );
        assert!(format_registry_base_opt_for("/tmp/bad\nline", false).is_none());

        // Windows: normalizes backslashes, double-quotes spaces/& metacharacters, rejects %/!/".
        assert_eq!(
            format_registry_base_opt_for(r"C:\Temp\openidea\pid-1\abc-1", true).as_deref(),
            Some("-Dorg.gradle.daemon.registry.base=C:/Temp/openidea/pid-1/abc-1"),
        );
        assert_eq!(
            format_registry_base_opt_for(r"C:\Users\First Last\AppData\Local\Temp\r&d", true).as_deref(),
            Some("\"-Dorg.gradle.daemon.registry.base=C:/Users/First Last/AppData/Local/Temp/r&d\""),
        );
        assert!(format_registry_base_opt_for(r"C:\Users\100%\Temp", true).is_none());
        assert!(format_registry_base_opt_for(r"C:\Users\bang!\Temp", true).is_none());
        assert!(format_registry_base_opt_for("C:\\Users\\a\"b\\Temp", true).is_none());
    }

    #[test]
    fn recognizes_gradle_commands() {
        assert!(is_gradle_command("gradle"));
        assert!(is_gradle_command("gradle.bat"));
        assert!(is_gradle_command("/proj/gradlew"));
        assert!(is_gradle_command(r"C:\proj\gradlew.bat"));
        assert!(!is_gradle_command("mvn"));
        assert!(!is_gradle_command("gradlew.sh"));
    }
}
