//! Installs built-in CLIs into IDE-owned npm prefixes and updates the npm installation selected by the launcher.
use crate::{AgentManager, AgentSource, provider};
use ide_core::{CancellationToken, IdeError, IdeResult, error::ErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;
use std::{
    fs, io,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentCliOffer {
    pub current: String,
    pub latest: String,
    pub prefix: PathBuf,
    #[serde(default)]
    pub managed_install: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum AgentCliUpdateResult {
    Available(AgentCliOffer),
    InstallManaged(AgentCliOffer),
    #[serde(rename_all = "camelCase")]
    Permission {
        current: String,
        latest: String,
        prefix: PathBuf,
        managed_offer: Option<AgentCliOffer>,
    },
    Current {
        current: String,
    },
    Channel {
        current: String,
    },
    Updated {
        current: String,
    },
    Unmanaged {
        current: Option<String>,
        latest: Option<String>,
    },
    Error {
        code: String,
    },
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum AgentCliInstallResult {
    Installed,
    NodeRequired,
    Error { code: String },
}

pub(crate) fn package(id: &str) -> Option<&'static str> {
    Some(match id {
        "claude" => "@anthropic-ai/claude-code",
        "codex" => "@openai/codex",
        "gemini" => "@google/gemini-cli",
        "opencode" => "opencode-ai",
        "copilot" => "@github/copilot",
        "qwen" => "@qwen-code/qwen-code",
        "auggie" => "@augmentcode/auggie",
        "qoder" => "@qoder-ai/qodercli",
        "codebuddy" => "@tencent-ai/codebuddy-code",
        "deepcode" => "@vegamo/deepcode-cli",
        "omp" => "@oh-my-pi/pi-coding-agent",
        _ => return None,
    })
}

impl AgentManager {
    /// Installs the built-in CLI into an npm prefix owned by the IDE on this host.
    pub fn cli_install(
        &self,
        id: &str,
        approved_command: &str,
        cancel: &CancellationToken,
    ) -> IdeResult<AgentCliInstallResult> {
        use AgentCliInstallResult::*;
        let spec = self.shared.paths.provider_specs().into_iter().find(|spec| spec.id == id);
        let (Some(spec), Some(pkg), Some(builtin)) = (spec, package(id), provider::builtin_spec(id)) else {
            return Err(IdeError::invalid("This agent has no built-in CLI installer"));
        };
        if spec.source != AgentSource::Builtin || spec.command != builtin.command {
            return Err(IdeError::invalid("This agent has no built-in CLI installer"));
        }
        let prefix = self.shared.paths.cli_dir.join(id);
        if install_command(&prefix, pkg).as_deref() != Some(approved_command) {
            return Err(IdeError::invalid("The CLI install command changed. Reopen Agent Setup and try again."));
        }
        if provider::installed_with_env(spec.executable(), &spec.env) {
            return Ok(Installed);
        }
        let search = ide_core::tool_path::search_path();
        let Some(npm) = ide_core::process::find_executable("npm", &search)
            .filter(|_| ide_core::process::find_executable("node", &search).is_some())
        else {
            return Ok(NodeRequired);
        };
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let _lock = lock_prefix(&prefix)?;
        if managed_cli(&prefix, pkg, &builtin.command).is_some() {
            return Ok(Installed);
        }
        let installation = Installation::at(&prefix, pkg, &builtin.command);
        // Only publish a CLI after npm has finished and its launcher has been verified.
        let marker = prefix.join(INSTALLED_MARKER);
        if marker.exists() {
            fs::remove_file(&marker)?;
        }
        let spec = format!("{pkg}@latest");
        match run_npm(&npm, &install_args(prefix.to_str().unwrap(), &spec), cancel) {
            Err(error) if error.kind == ErrorKind::Unavailable => return Ok(Error { code: error.message }),
            result => result?,
        };
        if installation.version(&installation.link, pkg, &builtin.command)?.is_none()
            || !provider::installed_with_env(&installation.link.to_string_lossy(), &[])
        {
            return Err(IdeError::invalid("npm installation verification failed"));
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        fs::write(marker, [])?;
        Ok(Installed)
    }

    pub fn cli_update(
        &self,
        id: &str,
        offer: Option<&AgentCliOffer>,
        cancel: &CancellationToken,
    ) -> IdeResult<AgentCliUpdateResult> {
        let spec = self.shared.spec(id).ok_or_else(|| IdeError::invalid(format!("unknown agent {id}")))?;
        let (Some(pkg), Some(builtin)) = (package(id), provider::builtin_spec(id)) else {
            return Ok(AgentCliUpdateResult::Unmanaged { current: None, latest: None });
        };
        if spec.source != AgentSource::Builtin {
            return Ok(AgentCliUpdateResult::Unmanaged { current: None, latest: None });
        }
        let has_managed_cli = spec.managed_cli.is_some();
        let is_default_command = spec.command == builtin.command;
        let resolved = spec.resolve_for_launch(&self.shared.paths.project_root);
        let program = Path::new(&resolved.command);
        let search = ide_core::tool_path::search_path();
        let Some(npm) = ide_core::process::find_executable("npm", &search) else {
            let current = detect_cli_version(program, &resolved.env, cancel)?;
            return Ok(AgentCliUpdateResult::Unmanaged { current, latest: None });
        };
        let prefix = self.shared.paths.cli_dir.join(id);
        let active_managed = has_managed_cli.then_some(prefix.as_path());
        let fallback_managed = (!has_managed_cli
            && is_default_command
            && ide_core::process::find_executable("node", &search).is_some()
            && prefix.to_str().is_some())
        .then_some(prefix.as_path());
        let needs_managed_lock = offer.is_some()
            && (active_managed.is_some() || offer.is_some_and(|o| o.managed_install && o.prefix == prefix));
        let _lock = if needs_managed_lock { Some(lock_prefix(&prefix)?) } else { None };
        match maintain(
            &npm,
            program,
            &resolved.env,
            &builtin.command,
            pkg,
            active_managed,
            fallback_managed,
            offer,
            cancel,
        ) {
            Err(e) if e.kind == ErrorKind::Unavailable => Ok(AgentCliUpdateResult::Error { code: e.message }),
            result => result,
        }
    }

    /// Removes the IDE-managed npm prefix for built-in agent `id` so the launcher falls back to PATH.
    pub fn cli_remove_managed(&self, id: &str) -> IdeResult<()> {
        if package(id).is_none() || provider::builtin_spec(id).is_none() {
            return Err(IdeError::invalid("This agent has no managed CLI installation"));
        }
        let prefix = self.shared.paths.cli_dir.join(id);
        if !prefix.exists() {
            return Ok(());
        }
        let lock = lock_prefix(&prefix)?;
        let marker = prefix.join(INSTALLED_MARKER);
        if marker.exists() {
            fs::remove_file(&marker)?;
        }
        drop(lock);
        fs::remove_dir_all(&prefix)?;
        Ok(())
    }
}

const INSTALLED_MARKER: &str = ".openidea-installed";

fn lock_prefix(prefix: &Path) -> IdeResult<fs::File> {
    fs::create_dir_all(prefix)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(prefix.join(".openidea-install.lock"))?;
    lock.try_lock().map_err(|error| match error {
        fs::TryLockError::WouldBlock => IdeError::new(ErrorKind::AlreadyExists, "CLI installation is in progress"),
        fs::TryLockError::Error(error) => error.into(),
    })?;
    Ok(lock)
}

pub(crate) fn managed_cli(prefix: &Path, pkg: &str, bin: &str) -> Option<PathBuf> {
    let link = Installation::at(prefix, pkg, bin).link;
    (prefix.join(INSTALLED_MARKER).is_file() && provider::installed_with_env(&link.to_string_lossy(), &[]))
        .then_some(link)
}

pub(crate) fn install_command(prefix: &Path, pkg: &str) -> Option<String> {
    let spec = format!("{pkg}@latest");
    let args = install_args(prefix.to_str()?, &spec);
    Some(provider::render_shell_command(Path::new("npm"), args, cfg!(windows)))
}

fn install_args<'a>(prefix: &'a str, spec: &'a str) -> [&'a str; 7] {
    ["install", "-g", "--prefix", prefix, "--no-audit", "--no-fund", spec]
}

struct Installation {
    modules: PathBuf,
    folder: PathBuf,
    link: PathBuf,
}

impl Installation {
    fn at(prefix: &Path, pkg: &str, bin: &str) -> Self {
        let modules = prefix.join(if cfg!(windows) { "node_modules" } else { "lib/node_modules" });
        let link = if cfg!(windows) { prefix.join(format!("{bin}.cmd")) } else { prefix.join("bin").join(bin) };
        Self { folder: modules.join(pkg), modules, link }
    }

    fn version(&self, program: &Path, pkg: &str, bin: &str) -> IdeResult<Option<String>> {
        if !program.is_absolute() || !self.folder.try_exists()? || !self.link.try_exists()? || !program.try_exists()? {
            return Ok(None);
        }
        let folder = ide_core::canonicalize(&self.folder)?;
        if fs::symlink_metadata(&self.folder)?.is_symlink()
            || ide_core::canonicalize(program)? != ide_core::canonicalize(&self.link)?
        {
            return Ok(None);
        }
        let manifest = self.folder.join("package.json");
        if !manifest.try_exists()? {
            return Ok(None);
        }
        let manifest: Value = serde_json::from_slice(&fs::read(manifest)?)
            .map_err(|_| IdeError::invalid("Invalid npm package manifest"))?;
        let entry = manifest["bin"].as_str().or_else(|| manifest["bin"][bin].as_str());
        let Some(entry) = entry.filter(|_| manifest["name"] == pkg) else { return Ok(None) };
        let Some(version) = manifest["version"].as_str() else {
            return Err(IdeError::invalid("Missing npm package version"));
        };
        let entry = folder.join(entry);
        if !entry.try_exists()? {
            return Ok(None);
        }
        let entry = ide_core::canonicalize(entry)?;
        if !entry.starts_with(&folder) {
            return Ok(None);
        }
        #[cfg(unix)]
        let owns = fs::symlink_metadata(&self.link)?.is_symlink() && ide_core::canonicalize(&self.link)? == entry;
        #[cfg(windows)]
        let owns = {
            let prefix = ide_core::canonicalize(self.link.parent().unwrap())?;
            let Ok(target) = entry.strip_prefix(prefix) else { return Ok(None) };
            let needle = format!("%dp0%\\{}\"", target.display()).to_lowercase();
            fs::read_to_string(&self.link)?.replace('/', "\\").to_lowercase().contains(&needle)
        };
        Ok(owns.then(|| version.to_owned()))
    }

    fn writable(&self) -> io::Result<bool> {
        for dir in [&*self.folder, self.folder.parent().unwrap(), &self.modules, self.link.parent().unwrap()] {
            #[cfg(unix)]
            let access: io::Result<()> =
                rustix::fs::accessat(rustix::fs::CWD, dir, rustix::fs::Access::WRITE_OK, rustix::fs::AtFlags::empty())
                    .map_err(Into::into);
            #[cfg(windows)]
            let access = tempfile::tempfile_in(dir).map(drop);
            match access {
                Err(e) if matches!(e.kind(), io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem) => {
                    return Ok(false);
                }
                other => other?,
            }
        }
        Ok(true)
    }
}

fn stable(version: &str) -> Option<semver::Version> {
    semver::Version::parse(version).ok().filter(|v| v.pre.is_empty() && v.build.is_empty())
}

fn parse_npm_version(text: &str) -> Option<String> {
    fn version(value: &Value) -> Option<&str> {
        match value {
            Value::String(version) => Some(version),
            Value::Array(versions) if versions.len() == 1 => version(&versions[0]),
            Value::Object(fields) => fields.get("version").and_then(version),
            _ => None,
        }
    }

    let text = text.trim().trim_start_matches('\u{feff}').trim();
    let candidate = serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|value| version(&value).map(str::to_owned))
        .unwrap_or_else(|| text.to_owned());
    semver::Version::parse(&candidate).ok().map(|_| candidate)
}

fn parse_cli_version(text: &str) -> Option<String> {
    text.split_whitespace().find_map(|word| {
        let trimmed = word
            .trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | ';' | ':' | '"' | '\''))
            .trim_end_matches('.')
            .trim_start_matches('v');
        semver::Version::parse(trimmed).ok().map(|_| trimmed.to_owned())
    })
}

fn detect_cli_version(
    program: &Path,
    program_env: &[(String, String)],
    cancel: &CancellationToken,
) -> IdeResult<Option<String>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if !program.is_absolute() || !program.try_exists()? {
        return Ok(None);
    }
    let mut cmd = Command::new(program);
    ide_core::process::prepare(&mut cmd);
    cmd.arg("--version")
        .envs(ide_core::process::shell_env())
        .env("PATH", ide_core::tool_path::search_path())
        .envs(program_env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    match ide_tools::run_streamed(cmd, cancel, &|_| {}) {
        Ok(output) => Ok(parse_cli_version(&output)),
        Err(e) if e.kind == ErrorKind::Cancelled => Err(e),
        Err(_) => Ok(None),
    }
}

fn install_managed_version(
    npm: &Path,
    prefix: &Path,
    pkg: &str,
    bin: &str,
    version: &str,
    cancel: &CancellationToken,
) -> IdeResult<()> {
    let prefix_str = prefix.to_str().ok_or_else(|| IdeError::invalid("Invalid managed CLI prefix"))?;
    fs::create_dir_all(prefix)?;
    let marker = prefix.join(INSTALLED_MARKER);
    if marker.exists() {
        fs::remove_file(&marker)?;
    }
    let spec = format!("{pkg}@{version}");
    run_npm(npm, &install_args(prefix_str, &spec), cancel)?;
    let installation = Installation::at(prefix, pkg, bin);
    if installation.version(&installation.link, pkg, bin)?.as_deref() != Some(version)
        || !provider::installed_with_env(&installation.link.to_string_lossy(), &[])
    {
        return Err(IdeError::invalid("npm installation verification failed"));
    }
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    fs::write(marker, [])?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn maintain(
    npm: &Path,
    program: &Path,
    program_env: &[(String, String)],
    bin: &str,
    pkg: &str,
    active_managed: Option<&Path>,
    fallback_managed: Option<&Path>,
    approved: Option<&AgentCliOffer>,
    cancel: &CancellationToken,
) -> IdeResult<AgentCliUpdateResult> {
    use AgentCliUpdateResult::*;
    let run = |args: &[&str]| run_npm(npm, args, cancel);
    let output;
    let prefix = if let Some(prefix) = active_managed {
        prefix
    } else {
        output = run(&["prefix", "-g"])?;
        Path::new(output.trim_end())
    };
    if !prefix.is_absolute() {
        return Err(IdeError::invalid("Invalid npm global prefix"));
    }
    let installation = Installation::at(prefix, pkg, bin);
    let managed_version = installation.version(program, pkg, bin)?;
    if managed_version.is_none() && active_managed.is_some() {
        return Ok(Unmanaged { current: None, latest: None });
    }
    let latest = parse_npm_version(&run(&["view", &format!("{pkg}@latest"), "version", "--json"])?)
        .ok_or_else(|| IdeError::invalid("Invalid npm version response"))?;
    let Some(current) = managed_version else {
        let Some(current) = detect_cli_version(program, program_env, cancel)? else {
            return Ok(Unmanaged { current: None, latest: Some(latest) });
        };
        let (Some(before), Some(after)) = (stable(&current), stable(&latest)) else {
            return Ok(Channel { current });
        };
        if before >= after {
            return Ok(Current { current });
        }
        let Some(managed_prefix) = fallback_managed else {
            return Ok(Unmanaged { current: Some(current), latest: Some(latest) });
        };
        let offer = AgentCliOffer { current, latest, prefix: managed_prefix.to_owned(), managed_install: true };
        if approved != Some(&offer) {
            return Ok(InstallManaged(offer));
        }
        install_managed_version(npm, managed_prefix, pkg, bin, &offer.latest, cancel)?;
        return Ok(Updated { current: offer.latest });
    };
    let (Some(before), Some(after)) = (stable(&current), stable(&latest)) else {
        return Ok(Channel { current });
    };
    if before >= after {
        return Ok(Current { current });
    }
    let offer = AgentCliOffer {
        current: current.clone(),
        latest: latest.clone(),
        prefix: prefix.to_owned(),
        managed_install: false,
    };
    if !installation.writable()? {
        let managed_offer = fallback_managed.map(|p| AgentCliOffer {
            current: current.clone(),
            latest: latest.clone(),
            prefix: p.to_owned(),
            managed_install: true,
        });
        if let Some(ref managed) = managed_offer
            && approved == Some(managed)
        {
            install_managed_version(npm, &managed.prefix, pkg, bin, &managed.latest, cancel)?;
            return Ok(Updated { current: managed.latest.clone() });
        }
        return Ok(Permission { current, latest, prefix: prefix.to_owned(), managed_offer });
    }
    if approved != Some(&offer) {
        return Ok(Available(offer));
    }
    run(&install_args(prefix.to_str().unwrap(), &format!("{pkg}@{}", offer.latest)))?;
    if installation.version(program, pkg, bin)?.as_ref() != Some(&offer.latest) {
        return Err(IdeError::invalid("npm installation verification failed"));
    }
    if active_managed.is_some() {
        fs::write(prefix.join(INSTALLED_MARKER), [])?;
    }
    Ok(Updated { current: offer.latest })
}

fn run_npm(npm: &Path, args: &[&str], cancel: &CancellationToken) -> IdeResult<String> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let mut cmd = Command::new(npm);
    cmd.args(args)
        // Never npm's own folder: Windows looks for a command in the current folder before `PATH`, so a
        // version manager's `npm` shim started there finds itself again, without end (#15267).
        .current_dir(crate::home_dir().filter(|dir| dir.is_dir()).unwrap_or_else(std::env::temp_dir))
        .env("PATH", ide_core::tool_path::search_path())
        .env("NPM_CONFIG_UPDATE_NOTIFIER", "false")
        .env("NPM_CONFIG_LOGLEVEL", "error");
    ide_tools::run_streamed(cmd, cancel, &|_| {}).map_err(|e| {
        if e.kind == ErrorKind::Cancelled {
            return e;
        }
        // npm diagnostics can contain private registry URLs; expose only known codes.
        let code = e
            .message
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .find(|w| {
                matches!(
                    *w,
                    "EACCES" | "EPERM" | "EROFS" | "ENOTFOUND" | "EAI_AGAIN" | "ETIMEDOUT" | "E404" | "E401" | "E403"
                )
            })
            .unwrap_or("npm");
        IdeError::unavailable(code)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    const PKG: &str = "@anthropic-ai/claude-code";

    struct Fixture {
        root: TempDir,
        install: Installation,
    }

    impl Fixture {
        fn new() -> Self {
            let root = tempfile::Builder::new().prefix("全局 prefix ").tempdir().unwrap();
            let install = Installation::at(root.path(), PKG, "claude");
            fs::create_dir_all(&install.folder).unwrap();
            fs::create_dir_all(install.link.parent().unwrap()).unwrap();
            fs::write(install.folder.join("entry.js"), "").unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(install.folder.join("entry.js"), &install.link).unwrap();
            #[cfg(windows)]
            fs::write(&install.link, r#"@"%dp0%\node_modules\@anthropic-ai\claude-code\entry.js""#).unwrap();
            let fixture = Self { root, install };
            fixture.manifest(PKG, "2.1.9");
            fixture
        }

        fn manifest(&self, name: &str, version: &str) {
            fs::write(
                self.install.folder.join("package.json"),
                json!({"name":name,"version":version,"bin":{"claude":"entry.js"}}).to_string(),
            )
            .unwrap();
        }
        fn version(&self) -> Option<String> {
            self.install.version(&self.install.link, PKG, "claude").unwrap()
        }

        #[cfg(unix)]
        fn npm(&self, script: &str) -> PathBuf {
            use std::os::unix::fs::PermissionsExt;
            let path = self.root.path().join("npm");
            fs::write(&path, format!("#!/bin/sh\nset -eu\nstart=$PWD\ncd \"$(dirname \"$0\")\"\n{script}\n")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        }
    }

    #[test]
    fn requires_the_selected_install_and_its_exact_package_entry() {
        let f = Fixture::new();
        assert_eq!(f.version().as_deref(), Some("2.1.9"));
        let other = f.root.path().join("other");
        fs::write(&other, "").unwrap();
        assert_eq!(f.install.version(&other, PKG, "claude").unwrap(), None);
        f.manifest("other-package", "2.1.9");
        assert_eq!(f.version(), None);
        f.manifest(PKG, "2.1.9");
        fs::remove_file(&f.install.link).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, &f.install.link).unwrap();
        #[cfg(windows)]
        fs::write(&f.install.link, r#"@"%dp0%\other""#).unwrap();
        assert_eq!(f.version(), None);
    }

    #[test]
    fn parses_cli_version_output_across_formats() {
        assert_eq!(
            parse_cli_version("GitHub Copilot CLI 1.0.110.\nRun 'copilot update' to check for updates.\n").as_deref(),
            Some("1.0.110")
        );
        assert_eq!(parse_cli_version("2.1.181 (Claude Code)\n").as_deref(), Some("2.1.181"));
        assert_eq!(parse_cli_version("codex-cli 0.164.0\n").as_deref(), Some("0.164.0"));
        assert_eq!(parse_cli_version("v1.2.3-beta.1\n").as_deref(), Some("1.2.3-beta.1"));
        assert_eq!(parse_cli_version("no version here"), None);
    }

    #[test]
    fn parses_npm_version_responses_across_output_formats() {
        for response in
            ["\"2.1.12\"", "[\"2.1.12\"]", "{\"version\":\"2.1.12\"}", "2.1.12", "  2.1.12\n", "\u{feff}2.1.12\n"]
        {
            assert_eq!(parse_npm_version(response), Some("2.1.12".into()), "{response:?}");
        }
        for response in ["", "null", "[]", "[\"1.0.0\",\"2.0.0\"]", "not-a-version"] {
            assert_eq!(parse_npm_version(response), None, "{response:?}");
        }
    }

    #[cfg(unix)]
    const NPM: &str = r#"case "$1" in
prefix) pwd -P ;;
view) cat latest ;;
install)
    test "$2" = "-g" && test "$3" = "--prefix" && test "$4" = "$(pwd -P)"
    test "$7" = "@anthropic-ai/claude-code@2.1.12"
    cp updated.json "$4/lib/node_modules/@anthropic-ai/claude-code/package.json"
    touch installed ;;
*) exit 2 ;;
esac"#;

    #[cfg(unix)]
    #[test]
    fn installs_only_the_confirmed_offer_and_rechecks_ownership() {
        use AgentCliUpdateResult::*;
        let f = Fixture::new();
        let npm = f.npm(NPM);
        let cancel = CancellationToken::new();
        let run = |offer: Option<&AgentCliOffer>| {
            maintain(&npm, &f.install.link, &[], "claude", PKG, None, None, offer, &cancel).unwrap()
        };
        let latest = f.root.path().join("latest");
        fs::write(&latest, r#""2.1.12""#).unwrap();
        let Available(offer) = run(None) else { panic!("expected an offer") };
        for different in [
            AgentCliOffer { prefix: PathBuf::from("/other"), ..offer.clone() },
            AgentCliOffer { current: "2.0.0".into(), ..offer.clone() },
            AgentCliOffer { managed_install: true, ..offer.clone() },
        ] {
            assert_eq!(run(Some(&different)), Available(offer.clone()));
        }
        fs::write(&latest, r#""2.2.0""#).unwrap();
        assert!(matches!(run(Some(&offer)), Available(new) if new.latest == "2.2.0"));
        fs::write(&latest, r#""2.0.0""#).unwrap();
        assert!(matches!(run(Some(&offer)), Current { .. }));
        fs::write(&latest, r#""2.2.0-beta.1""#).unwrap();
        assert!(matches!(run(Some(&offer)), Channel { .. }));
        fs::write(&latest, r#""2.1.12""#).unwrap();
        f.manifest("other-package", "2.1.9");
        assert_eq!(run(Some(&offer)), Unmanaged { current: None, latest: Some("2.1.12".into()) });
        assert!(!f.root.path().join("installed").exists());
        f.manifest(PKG, "2.1.12");
        fs::copy(f.install.folder.join("package.json"), f.root.path().join("updated.json")).unwrap();
        f.manifest(PKG, "2.1.9");
        assert_eq!(run(Some(&offer)), Updated { current: "2.1.12".into() });
        assert!(f.root.path().join("installed").exists());
        assert_eq!(run(None), Current { current: "2.1.12".into() });
    }

    #[cfg(unix)]
    #[test]
    fn permission_failure_never_starts_an_install_and_supports_managed_fallback() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        let managed_root = tempfile::tempdir().unwrap();
        let managed_prefix = managed_root.path().join("claude");
        let npm = f.npm(
            r#"case "$1" in
prefix) pwd -P ;;
view) cat latest ;;
install)
    test "$2" = "-g" && test "$3" = "--prefix"
    prefix="$4"
    mkdir -p "$prefix/lib/node_modules/@anthropic-ai/claude-code" "$prefix/bin"
    printf '#!/bin/sh\necho "2.1.12 (Claude Code)"\n' > "$prefix/lib/node_modules/@anthropic-ai/claude-code/entry.js"
    chmod 755 "$prefix/lib/node_modules/@anthropic-ai/claude-code/entry.js"
    printf '{"name":"@anthropic-ai/claude-code","version":"2.1.12","bin":{"claude":"entry.js"}}\n' > "$prefix/lib/node_modules/@anthropic-ai/claude-code/package.json"
    ln -sf "../lib/node_modules/@anthropic-ai/claude-code/entry.js" "$prefix/bin/claude"
    touch "$prefix/installed" ;;
*) exit 2 ;;
esac"#,
        );
        fs::write(f.root.path().join("latest"), r#""2.1.12""#).unwrap();
        let run = |fallback: Option<&Path>, offer: Option<&AgentCliOffer>| {
            maintain(&npm, &f.install.link, &[], "claude", PKG, None, fallback, offer, &CancellationToken::new())
                .unwrap()
        };
        let AgentCliUpdateResult::Available(offer) = run(Some(&managed_prefix), None) else {
            panic!("expected an offer")
        };
        fs::set_permissions(&f.install.folder, fs::Permissions::from_mode(0o555)).unwrap();
        // root can write even when no mode bit grants write permission.
        if tempfile::tempfile_in(&f.install.folder).is_err() {
            let expected_managed = AgentCliOffer {
                current: "2.1.9".into(),
                latest: "2.1.12".into(),
                prefix: managed_prefix.clone(),
                managed_install: true,
            };
            assert_eq!(
                run(Some(&managed_prefix), Some(&offer)),
                AgentCliUpdateResult::Permission {
                    current: offer.current.clone(),
                    latest: offer.latest.clone(),
                    prefix: offer.prefix.clone(),
                    managed_offer: Some(expected_managed.clone()),
                }
            );
            assert!(!f.root.path().join("installed").exists());
            assert_eq!(
                run(Some(&managed_prefix), Some(&expected_managed)),
                AgentCliUpdateResult::Updated { current: "2.1.12".into() }
            );
            assert!(managed_prefix.join(INSTALLED_MARKER).is_file());
            assert!(managed_cli(&managed_prefix, PKG, "claude").is_some());
        }
        fs::set_permissions(&f.install.folder, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!f.root.path().join("installed").exists());
    }

    #[cfg(unix)]
    #[test]
    fn non_npm_binary_checks_version_and_installs_into_managed_prefix() {
        use AgentCliUpdateResult::*;
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        let managed_root = tempfile::tempdir().unwrap();
        let managed_prefix = managed_root.path().join("copilot");
        let standalone = managed_root.path().join("copilot-bin");
        fs::write(
            &standalone,
            "#!/bin/sh\necho 'GitHub Copilot CLI 1.0.110.'\necho \"Run 'copilot update' to check for updates.\"\n",
        )
        .unwrap();
        fs::set_permissions(&standalone, fs::Permissions::from_mode(0o755)).unwrap();
        let npm = f.npm(
            r#"case "$1" in
prefix) pwd -P ;;
view) cat latest ;;
install)
    test "$2" = "-g" && test "$3" = "--prefix"
    prefix="$4"
    test "$7" = "@github/copilot@1.0.118"
    mkdir -p "$prefix/lib/node_modules/@github/copilot" "$prefix/bin"
    printf '#!/bin/sh\necho "GitHub Copilot CLI 1.0.118."\n' > "$prefix/lib/node_modules/@github/copilot/entry.js"
    chmod 755 "$prefix/lib/node_modules/@github/copilot/entry.js"
    printf '{"name":"@github/copilot","version":"1.0.118","bin":{"copilot":"entry.js"}}\n' > "$prefix/lib/node_modules/@github/copilot/package.json"
    ln -sf "../lib/node_modules/@github/copilot/entry.js" "$prefix/bin/copilot" ;;
*) exit 2 ;;
esac"#,
        );
        let cancel = CancellationToken::new();
        let latest = f.root.path().join("latest");

        // Already up to date -> Current
        fs::write(&latest, r#""1.0.110""#).unwrap();
        assert_eq!(
            maintain(&npm, &standalone, &[], "copilot", "@github/copilot", None, Some(&managed_prefix), None, &cancel)
                .unwrap(),
            Current { current: "1.0.110".into() }
        );

        // Newer release without managed fallback (e.g. custom executable override) -> Unmanaged with versions
        fs::write(&latest, r#""1.0.118""#).unwrap();
        assert_eq!(
            maintain(&npm, &standalone, &[], "copilot", "@github/copilot", None, None, None, &cancel).unwrap(),
            Unmanaged { current: Some("1.0.110".into()), latest: Some("1.0.118".into()) }
        );

        // Newer release with managed fallback -> InstallManaged offer, then Updated on confirmation
        let expected_offer = AgentCliOffer {
            current: "1.0.110".into(),
            latest: "1.0.118".into(),
            prefix: managed_prefix.clone(),
            managed_install: true,
        };
        assert_eq!(
            maintain(&npm, &standalone, &[], "copilot", "@github/copilot", None, Some(&managed_prefix), None, &cancel)
                .unwrap(),
            InstallManaged(expected_offer.clone())
        );
        assert_eq!(
            maintain(
                &npm,
                &standalone,
                &[],
                "copilot",
                "@github/copilot",
                None,
                Some(&managed_prefix),
                Some(&expected_offer),
                &cancel,
            )
            .unwrap(),
            Updated { current: "1.0.118".into() }
        );
        let managed_link = managed_cli(&managed_prefix, "@github/copilot", "copilot").expect("managed link installed");
        assert_eq!(
            maintain(
                &npm,
                &managed_link,
                &[],
                "copilot",
                "@github/copilot",
                Some(&managed_prefix),
                None,
                None,
                &cancel,
            )
            .unwrap(),
            Current { current: "1.0.118".into() }
        );
    }

    #[cfg(unix)]
    #[test]
    fn npm_does_not_run_in_its_own_folder() {
        let f = Fixture::new();
        let npm = f.npm(r#"(cd "$start" && pwd -P) > cwd"#);
        run_npm(&npm, &["view"], &CancellationToken::new()).unwrap();
        let cwd = fs::read_to_string(f.root.path().join("cwd")).unwrap();
        let own = ide_core::canonicalize(f.root.path()).unwrap();
        assert!(!cwd.trim().is_empty());
        assert_ne!(Path::new(cwd.trim()), own);
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_stops_a_running_npm_process() {
        use std::time::{Duration, Instant};
        let f = Fixture::new();
        let npm = f.npm(
            r#"case "$1" in
prefix) pwd -P ;;
view) echo '"2.1.12"' ;;
install) touch started; exec sleep 30 ;;
esac"#,
        );
        let cancel = CancellationToken::new();
        let AgentCliUpdateResult::Available(offer) =
            maintain(&npm, &f.install.link, &[], "claude", PKG, None, None, None, &cancel).unwrap()
        else {
            panic!("expected an offer")
        };
        let started = f.root.path().join("started");
        std::thread::scope(|s| {
            let op = s.spawn(|| maintain(&npm, &f.install.link, &[], "claude", PKG, None, None, Some(&offer), &cancel));
            let deadline = Instant::now() + Duration::from_secs(5);
            while !started.exists() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            cancel.cancel();
            assert!(started.exists());
            assert_eq!(op.join().unwrap().unwrap_err().kind, ErrorKind::Cancelled);
        });
        assert_eq!(f.version().as_deref(), Some("2.1.9"));
    }

    #[cfg(unix)]
    #[test]
    fn managed_cli_overrides_path_until_removed_and_respects_custom_executable() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let cli_dir = tmp.path().join("cli");
        let agents_dir = tmp.path().join("agents");
        fs::create_dir_all(&agents_dir).unwrap();
        let paths = crate::AgentPaths {
            project_root: tmp.path().to_path_buf(),
            store_dir: tmp.path().join("store"),
            worktrees_dir: tmp.path().join("worktrees"),
            models_file: tmp.path().join("models.json"),
            cli_dir: cli_dir.clone(),
            catalogs: std::sync::Arc::new(crate::AgentCatalogs::default()),
            custom_agents_dir: Some(agents_dir.clone()),
            home_dir: None,
            env_secrets: None,
        };
        let prefix = cli_dir.join("copilot");
        let install = Installation::at(&prefix, "@github/copilot", "copilot");
        fs::create_dir_all(&install.folder).unwrap();
        fs::create_dir_all(install.link.parent().unwrap()).unwrap();
        let entry = install.folder.join("entry.js");
        fs::write(&entry, "#!/bin/sh\necho 1.0.118\n").unwrap();
        fs::set_permissions(&entry, fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&entry, &install.link).unwrap();
        fs::write(prefix.join(INSTALLED_MARKER), []).unwrap();

        // Managed CLI takes precedence even if `copilot` also exists on PATH.
        let copilot = paths.provider_specs().into_iter().find(|s| s.id == "copilot").unwrap();
        assert_eq!(copilot.managed_cli.as_deref(), Some(install.link.to_string_lossy().as_ref()));

        // An explicit custom executable override still takes precedence over managed CLI.
        fs::write(agents_dir.join("copilot.toml"), "driver = \"copilot\"\ncommand = \"/custom/copilot\"\n").unwrap();
        let overridden = paths.provider_specs().into_iter().find(|s| s.id == "copilot").unwrap();
        assert_eq!(overridden.managed_cli, None);
        assert_eq!(overridden.command, "/custom/copilot");

        // Removing the custom override restores managed CLI; removing the managed copy clears it.
        fs::remove_file(agents_dir.join("copilot.toml")).unwrap();
        assert!(paths.provider_specs().into_iter().find(|s| s.id == "copilot").unwrap().managed_cli.is_some());
        let lock = lock_prefix(&prefix).unwrap();
        fs::remove_file(prefix.join(INSTALLED_MARKER)).unwrap();
        drop(lock);
        fs::remove_dir_all(&prefix).unwrap();
        assert_eq!(paths.provider_specs().into_iter().find(|s| s.id == "copilot").unwrap().managed_cli, None);
    }
}
