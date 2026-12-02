//! Per-user OS login / boot service registration for `openidea-server --scheduler`
//! (or `<desktop-exe> --scheduler`).
//!
//! Off by default (`agents.automations.autoStartService = false`). When the user enables it
//! and at least one scheduled automation is active, registers the user login service; when
//! disabled or when zero scheduled automations remain (after any in-flight claimed runs finish),
//! stops and unregisters the service.

use ide_core::{IdeError, IdeResult, IpcPath};
use parking_lot::{Mutex, RwLock};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const SERVICE_LABEL: &str = "ai.l0ng.openidea.scheduler";
pub const SYSTEMD_UNIT_NAME: &str = "openidea-scheduler.service";
const WINDOWS_SCRIPT_NAME: &str = "openidea-scheduler.cmd";
const OVERRIDE_ENV: &str = "OPENIDEA_BOOT_SERVICE_DIR";
const DISABLE_OS_CALLS_ENV: &str = "OPENIDEA_DISABLE_OS_SERVICE_CALLS";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ServicePlatform {
    Macos,
    Linux,
    Windows,
    Other,
}

impl ServicePlatform {
    pub fn host() -> Self {
        if cfg!(target_os = "macos") {
            Self::Macos
        } else if cfg!(target_os = "linux") {
            Self::Linux
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else {
            Self::Other
        }
    }
}

pub type CommandRunner = Arc<dyn Fn(&str, &[&str]) -> std::io::Result<(i32, String, String)> + Send + Sync>;

#[derive(Default)]
pub struct BootServiceManager {
    sync_lock: Mutex<()>,
    override_dir: RwLock<Option<PathBuf>>,
    executable_override: RwLock<Option<PathBuf>>,
    platform_override: RwLock<Option<ServicePlatform>>,
    command_runner: RwLock<Option<CommandRunner>>,
    last_error: Mutex<Option<String>>,
}

#[derive(Clone, Debug)]
pub struct BootServiceState {
    pub kind: String,
    pub registered: bool,
    pub path: Option<IpcPath>,
    pub error: Option<String>,
    pub linux_linger_enabled: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OsServicePresence {
    RegisteredAndActive,
    RegisteredIdle,
    ActiveUnregistered,
    Absent,
}

impl OsServicePresence {
    fn is_registered(self) -> bool {
        matches!(self, Self::RegisteredAndActive | Self::RegisteredIdle)
    }

    fn is_loaded_or_active(self) -> bool {
        !matches!(self, Self::Absent)
    }
}

impl BootServiceManager {
    pub fn with_override_dir(dir: Option<PathBuf>) -> Self {
        Self {
            sync_lock: Mutex::new(()),
            override_dir: RwLock::new(dir),
            executable_override: RwLock::new(None),
            platform_override: RwLock::new(None),
            command_runner: RwLock::new(None),
            last_error: Mutex::new(None),
        }
    }

    pub fn set_override_dir(&self, dir: Option<PathBuf>) {
        *self.override_dir.write() = dir;
    }

    pub fn set_executable_override(&self, exe: Option<PathBuf>) {
        *self.executable_override.write() = exe;
    }

    pub fn set_command_runner_for_test(&self, platform: ServicePlatform, runner: Option<CommandRunner>) {
        *self.platform_override.write() = runner.as_ref().map(|_| platform);
        *self.command_runner.write() = runner;
    }

    fn effective_platform(&self) -> ServicePlatform {
        self.platform_override.read().unwrap_or_else(ServicePlatform::host)
    }

    fn effective_override_dir(&self) -> Option<PathBuf> {
        self.override_dir
            .read()
            .clone()
            .or_else(|| std::env::var_os(OVERRIDE_ENV).filter(|v| !v.is_empty()).map(PathBuf::from))
    }

    fn uses_os_commands(&self) -> bool {
        if self.command_runner.read().is_some() {
            return true;
        }
        self.effective_override_dir().is_none() && std::env::var_os(DISABLE_OS_CALLS_ENV).is_none_or(|v| v != "1")
    }

    fn run_command(&self, program: &str, args: &[&str]) -> IdeResult<(i32, String, String)> {
        if let Some(runner) = self.command_runner.read().clone() {
            return runner(program, args).map_err(|e| IdeError::internal(format!("{program} failed to spawn: {e}")));
        }
        let out = std::process::Command::new(program)
            .args(args)
            .output()
            .map_err(|e| IdeError::internal(format!("{program} failed to spawn: {e}")))?;
        let code = out.status.code().unwrap_or(-1);
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        Ok((code, stdout, stderr))
    }

    fn run_checked(&self, program: &str, args: &[&str]) -> IdeResult<String> {
        let (code, stdout, stderr) = self.run_command(program, args)?;
        if code == 0 {
            return Ok(stdout);
        }
        let detail = stderr.trim();
        let msg = if detail.is_empty() { stdout.trim() } else { detail };
        Err(IdeError::internal(format!("{program} {} exited with {code}: {msg}", args.join(" "))))
    }

    fn scheduler_executable(&self) -> Option<PathBuf> {
        self.executable_override.read().clone().or_else(|| std::env::current_exe().ok())
    }

    pub fn service_kind_for(platform: ServicePlatform, remote: bool) -> &'static str {
        if remote && platform == ServicePlatform::Linux {
            "systemdUser"
        } else {
            match platform {
                ServicePlatform::Macos => "launchAgent",
                ServicePlatform::Linux => "systemdUser",
                ServicePlatform::Windows => "windowsStartup",
                ServicePlatform::Other => "backgroundHost",
            }
        }
    }

    pub fn service_kind(remote: bool) -> &'static str {
        Self::service_kind_for(ServicePlatform::host(), remote)
    }

    pub fn service_file_path(&self, home_dir: Option<&Path>) -> Option<PathBuf> {
        let platform = self.effective_platform();
        if let Some(dir) = self.effective_override_dir() {
            let filename = match platform {
                ServicePlatform::Macos => format!("{SERVICE_LABEL}.plist"),
                ServicePlatform::Windows => WINDOWS_SCRIPT_NAME.to_owned(),
                ServicePlatform::Linux | ServicePlatform::Other => SYSTEMD_UNIT_NAME.to_owned(),
            };
            return Some(dir.join(filename));
        }
        let home = home_dir?;
        match platform {
            ServicePlatform::Macos => {
                Some(home.join("Library").join("LaunchAgents").join(format!("{SERVICE_LABEL}.plist")))
            }
            ServicePlatform::Linux => Some(home.join(".config").join("systemd").join("user").join(SYSTEMD_UNIT_NAME)),
            ServicePlatform::Windows => {
                let appdata = std::env::var_os("APPDATA")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| home.join("AppData").join("Roaming"));
                Some(
                    appdata
                        .join("Microsoft")
                        .join("Windows")
                        .join("Start Menu")
                        .join("Programs")
                        .join("Startup")
                        .join(WINDOWS_SCRIPT_NAME),
                )
            }
            ServicePlatform::Other => None,
        }
    }

    fn macos_domain() -> String {
        #[cfg(target_os = "macos")]
        {
            format!("gui/{}", rustix::process::getuid().as_raw())
        }
        #[cfg(not(target_os = "macos"))]
        {
            "gui/501".to_owned()
        }
    }

    /// Queries the OS service manager, distinguishing confirmed `Absent` from `Err(...)` (unknown
    /// status, e.g. D-Bus / launchd unreachable) so `sync(..., false)` never deletes the service
    /// file when status cannot be determined.
    fn query_os_presence(&self, platform: ServicePlatform) -> IdeResult<OsServicePresence> {
        if !self.uses_os_commands() {
            return Ok(OsServicePresence::Absent);
        }
        match platform {
            ServicePlatform::Macos => {
                let job = format!("{}/{SERVICE_LABEL}", Self::macos_domain());
                let (code, stdout, stderr) = self.run_command("launchctl", &["print", &job])?;
                if code == 0 {
                    return Ok(OsServicePresence::RegisteredAndActive);
                }
                let combined = format!("{stdout}\n{stderr}");
                if code == 113 || combined.contains("Could not find service") {
                    return Ok(OsServicePresence::Absent);
                }
                let detail = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
                Err(IdeError::internal(format!("launchctl print {job} returned unknown status {code}: {detail}")))
            }
            ServicePlatform::Linux => {
                let (en_code, en_out, en_err) =
                    self.run_command("systemctl", &["--user", "is-enabled", SYSTEMD_UNIT_NAME])?;
                let en_state = en_out.trim();
                let enabled = if en_code == 0 && matches!(en_state, "enabled" | "enabled-runtime") {
                    true
                } else if matches!(
                    en_state,
                    "disabled" | "not-found" | "static" | "indirect" | "masked" | "linked" | "generated"
                ) {
                    false
                } else {
                    let detail = if en_err.trim().is_empty() { en_state } else { en_err.trim() };
                    return Err(IdeError::internal(format!(
                        "systemctl --user is-enabled {SYSTEMD_UNIT_NAME} returned unknown status {en_code}: {detail}"
                    )));
                };

                let (ac_code, ac_out, ac_err) =
                    self.run_command("systemctl", &["--user", "is-active", SYSTEMD_UNIT_NAME])?;
                let ac_state = ac_out.trim();
                let active = if ac_code == 0 && matches!(ac_state, "active" | "activating" | "reloading") {
                    true
                } else if matches!(ac_state, "inactive" | "failed" | "deactivating") {
                    false
                } else {
                    let detail = if ac_err.trim().is_empty() { ac_state } else { ac_err.trim() };
                    return Err(IdeError::internal(format!(
                        "systemctl --user is-active {SYSTEMD_UNIT_NAME} returned unknown status {ac_code}: {detail}"
                    )));
                };

                Ok(match (enabled, active) {
                    (true, true) => OsServicePresence::RegisteredAndActive,
                    (true, false) => OsServicePresence::RegisteredIdle,
                    (false, true) => OsServicePresence::ActiveUnregistered,
                    (false, false) => OsServicePresence::Absent,
                })
            }
            ServicePlatform::Windows | ServicePlatform::Other => Ok(OsServicePresence::Absent),
        }
    }

    fn is_os_registered(&self, platform: ServicePlatform, path: &Path) -> bool {
        if !path.is_file() {
            return false;
        }
        if !self.uses_os_commands() {
            return true;
        }
        match platform {
            ServicePlatform::Macos | ServicePlatform::Linux => {
                self.query_os_presence(platform).is_ok_and(OsServicePresence::is_registered)
            }
            ServicePlatform::Windows => std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0),
            ServicePlatform::Other => false,
        }
    }

    pub fn status(&self, home_dir: Option<&Path>, remote: bool) -> BootServiceState {
        let platform = self.effective_platform();
        let path = self.service_file_path(home_dir);
        let registered = path.as_ref().is_some_and(|p| self.is_os_registered(platform, p));
        let linux_linger_enabled = if platform == ServicePlatform::Linux { Some(check_linux_linger()) } else { None };
        BootServiceState {
            kind: Self::service_kind_for(platform, remote).to_owned(),
            registered,
            path: path.map(IpcPath),
            error: self.last_error.lock().clone(),
            linux_linger_enabled,
        }
    }

    /// Synchronizes the OS user service file and service manager state to match
    /// `(should_register, base_dir)`. Checks command results, retries activation even when the
    /// unit/plist file on disk is unchanged, and stops + unloads the worker BEFORE deleting the
    /// unit/plist file (keeping the file when status is unknown) so failed unregistrations retry.
    pub fn sync(&self, home_dir: Option<&Path>, base_dir: &Path, should_register: bool) -> IdeResult<BootServiceState> {
        let _guard = self.sync_lock.lock();
        let result = self.sync_locked(home_dir, base_dir, should_register);
        match &result {
            Ok(_) => *self.last_error.lock() = None,
            Err(err) => *self.last_error.lock() = Some(err.to_string()),
        }
        result
    }

    fn sync_locked(
        &self,
        home_dir: Option<&Path>,
        base_dir: &Path,
        should_register: bool,
    ) -> IdeResult<BootServiceState> {
        let platform = self.effective_platform();
        let Some(target) = self.service_file_path(home_dir) else {
            return Ok(self.status(home_dir, false));
        };
        let use_os = self.uses_os_commands();

        if should_register {
            let exe = self
                .scheduler_executable()
                .ok_or_else(|| IdeError::unavailable("cannot locate OpenIDEA executable for --scheduler"))?;
            let content = render_service_file_for(platform, &exe, base_dir)?;
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let file_changed = std::fs::read_to_string(&target).ok().as_deref() != Some(content.as_str());
            if file_changed {
                ide_vfs::write_atomic(&target, content.as_bytes())?;
            }
            if use_os {
                let already_registered = self.is_os_registered(platform, &target);
                if file_changed || !already_registered {
                    self.activate_os_service(platform, &target)?;
                }
            }
        } else {
            if use_os {
                // Propagate unknown status BEFORE touching `target` so the file stays for retry!
                let presence = self.query_os_presence(platform)?;
                if presence.is_loaded_or_active() || target.exists() {
                    self.deactivate_os_service(platform, presence)?;
                }
            }
            if target.exists() {
                match std::fs::remove_file(&target) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e.into()),
                }
            }
        }
        Ok(BootServiceState {
            kind: Self::service_kind_for(platform, false).to_owned(),
            registered: self.is_os_registered(platform, &target),
            path: Some(IpcPath(target)),
            error: None,
            linux_linger_enabled: if platform == ServicePlatform::Linux { Some(check_linux_linger()) } else { None },
        })
    }

    fn activate_os_service(&self, platform: ServicePlatform, path: &Path) -> IdeResult<()> {
        let path_str = path
            .to_str()
            .ok_or_else(|| IdeError::invalid(format!("service file path is not valid UTF-8: {}", path.display())))?;
        match platform {
            ServicePlatform::Macos => {
                let domain = Self::macos_domain();
                let job = format!("{domain}/{SERVICE_LABEL}");
                if self.query_os_presence(platform).is_ok_and(OsServicePresence::is_loaded_or_active) {
                    let _ = self.run_command("launchctl", &["bootout", &job]);
                }
                self.run_checked("launchctl", &["bootstrap", &domain, path_str])?;
                Ok(())
            }
            ServicePlatform::Linux => {
                self.run_checked("systemctl", &["--user", "daemon-reload"])?;
                self.run_checked("systemctl", &["--user", "enable", SYSTEMD_UNIT_NAME])?;
                Ok(())
            }
            ServicePlatform::Windows | ServicePlatform::Other => Ok(()),
        }
    }

    fn deactivate_os_service(&self, platform: ServicePlatform, presence: OsServicePresence) -> IdeResult<()> {
        match platform {
            ServicePlatform::Macos => {
                let domain = Self::macos_domain();
                let job = format!("{domain}/{SERVICE_LABEL}");
                if presence.is_loaded_or_active() {
                    let (code, stdout, stderr) = self.run_command("launchctl", &["bootout", &job])?;
                    let after = self.query_os_presence(platform)?;
                    if code != 0 && after.is_loaded_or_active() {
                        let detail = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
                        return Err(IdeError::internal(format!(
                            "launchctl bootout {job} exited with {code}: {detail}"
                        )));
                    }
                }
                Ok(())
            }
            ServicePlatform::Linux => {
                match presence {
                    OsServicePresence::RegisteredAndActive | OsServicePresence::RegisteredIdle => {
                        self.run_checked("systemctl", &["--user", "disable", "--now", SYSTEMD_UNIT_NAME])?;
                    }
                    OsServicePresence::ActiveUnregistered => {
                        self.run_checked("systemctl", &["--user", "stop", SYSTEMD_UNIT_NAME])?;
                    }
                    OsServicePresence::Absent => {}
                }
                self.run_checked("systemctl", &["--user", "daemon-reload"])?;
                Ok(())
            }
            ServicePlatform::Windows | ServicePlatform::Other => Ok(()),
        }
    }
}

pub fn render_service_file(exe: &Path, base_dir: &Path) -> IdeResult<String> {
    render_service_file_for(ServicePlatform::host(), exe, base_dir)
}

pub fn render_service_file_for(platform: ServicePlatform, exe: &Path, base_dir: &Path) -> IdeResult<String> {
    match platform {
        ServicePlatform::Macos => render_macos_plist(exe, base_dir),
        ServicePlatform::Windows => render_windows_cmd(exe, base_dir),
        ServicePlatform::Linux | ServicePlatform::Other => render_systemd_unit(exe, base_dir),
    }
}

fn validate_roundtrip_path<'a>(path: &'a Path, label: &str) -> IdeResult<&'a str> {
    let s = path.to_str().ok_or_else(|| IdeError::invalid(format!("{label} path is not valid UTF-8")))?;
    if s.is_empty() {
        return Err(IdeError::invalid(format!("{label} path cannot be empty")));
    }
    let has_root = path.is_absolute() || s.starts_with('/') || (s.len() >= 3 && s.as_bytes()[1] == b':');
    if !has_root {
        return Err(IdeError::invalid(format!("{label} path must be absolute: {s}")));
    }
    if s.chars().any(char::is_control) {
        return Err(IdeError::invalid(format!(
            "{label} path contains control characters or line breaks that cannot round-trip in a service file"
        )));
    }
    Ok(s)
}

pub fn render_macos_plist(exe: &Path, base_dir: &Path) -> IdeResult<String> {
    let exe_str = validate_roundtrip_path(exe, "scheduler executable")?;
    let home_str = validate_roundtrip_path(base_dir, "scheduler data")?;
    let log_path = base_dir.join("logs").join("scheduler.log");
    let log_str = validate_roundtrip_path(&log_path, "scheduler log")?;
    let exe_esc = xml_escape(exe_str);
    let home_esc = xml_escape(home_str);
    let log_esc = xml_escape(log_str);
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{SERVICE_LABEL}</string>
  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>ai.l0ng.openidea</string>
  </array>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe_esc}</string>
    <string>--scheduler</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>OPENIDEA_SERVER_HOME</key>
    <string>{home_esc}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardErrorPath</key>
  <string>{log_esc}</string>
</dict>
</plist>
"#
    ))
}

pub fn render_systemd_unit(exe: &Path, base_dir: &Path) -> IdeResult<String> {
    let exe_raw = validate_roundtrip_path(exe, "scheduler executable")?;
    let home_raw = validate_roundtrip_path(base_dir, "scheduler data")?;
    // Both `Environment=` and the executable path (`argv[0]`) of `ExecStart=` are resolved before
    // `$` variable expansion (`systemd.exec(5)`, `systemd.service(5)`), so `$` stays literal!
    let exe_str = systemd_escape_literal_quoted(exe_raw);
    let home_str = systemd_escape_literal_quoted(home_raw);
    Ok(format!(
        "[Unit]\n\
         Description=OpenIDEA Headless Agent Automation Scheduler\n\
         After=network-online.target\n\
         \n\
         [Service]\n\
         Type=simple\n\
         Environment=\"OPENIDEA_SERVER_HOME={home_str}\"\n\
         ExecStart=\"{exe_str}\" --scheduler\n\
         Restart=on-failure\n\
         RestartSec=10\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    ))
}

pub fn render_windows_cmd(exe: &Path, base_dir: &Path) -> IdeResult<String> {
    let exe_raw = validate_roundtrip_path(exe, "scheduler executable")?;
    let home_raw = validate_roundtrip_path(base_dir, "scheduler data")?;
    if exe_raw.contains('"') || home_raw.contains('"') {
        return Err(IdeError::invalid("Windows Startup script path cannot contain '\"'"));
    }
    let home_esc = cmd_escape(home_raw);
    let exe_esc = cmd_escape(exe_raw);
    Ok(format!("@echo off\r\nset \"OPENIDEA_SERVER_HOME={home_esc}\"\r\nstart \"\" /B \"{exe_esc}\" --scheduler\r\n"))
}

/// Escapes a double-quoted systemd value where `$` is literal (`Environment="KEY=VALUE"` and
/// `ExecStart="EXECUTABLE"` `argv[0]`): specifiers (`%` -> `%%`) and C escapes (`\` -> `\\`,
/// `"` -> `\"`) are interpreted, while `$` must remain literal.
fn systemd_escape_literal_quoted(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%")
}

fn cmd_escape(s: &str) -> String {
    s.replace('%', "%%")
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

fn check_linux_linger() -> bool {
    if let Ok(user) = std::env::var("USER").or_else(|_| std::env::var("LOGNAME"))
        && !user.is_empty()
        && Path::new("/var/lib/systemd/linger").join(user).exists()
    {
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    fn unescape_systemd_quoted(s: &str, expand_dollars: bool) -> String {
        let after_specifiers = s.replace("%%", "%");
        let after_dollars = if expand_dollars { after_specifiers.replace("$$", "$") } else { after_specifiers };
        let mut out = String::new();
        let mut chars = after_dollars.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                if let Some(next) = chars.next() {
                    out.push(next);
                }
            } else {
                out.push(c);
            }
        }
        out
    }

    #[test]
    fn systemd_unit_encodes_environment_and_exec_start_with_distinct_rules_and_rejects_bad_paths() {
        let exe = Path::new("/opt/openidea$bin/with \"quotes\"\\slash/open%idea");
        let home = Path::new("/home/dev&co/100%data$dir/\"sub\"\\path");

        let plist = render_macos_plist(exe, home).unwrap();
        assert!(plist.contains("dev&amp;co"));

        let unit = render_systemd_unit(exe, home).unwrap();
        let env_line = unit.lines().find(|l| l.starts_with("Environment=")).unwrap();
        let exec_line = unit.lines().find(|l| l.starts_with("ExecStart=")).unwrap();

        // Both Environment= and ExecStart= argv[0] keep `$` literal while escaping `\`, `"`, and `%`.
        assert!(env_line.contains("100%%data$dir"));
        assert!(!env_line.contains("data$$dir"));
        let env_inner =
            env_line.strip_prefix("Environment=\"OPENIDEA_SERVER_HOME=").unwrap().strip_suffix('"').unwrap();
        assert_eq!(unescape_systemd_quoted(env_inner, false), home.to_str().unwrap());

        assert!(exec_line.contains("openidea$bin"));
        assert!(!exec_line.contains("openidea$$bin"));
        assert!(exec_line.contains("open%%idea"));
        let exec_inner = exec_line.strip_prefix("ExecStart=\"").unwrap().strip_suffix("\" --scheduler").unwrap();
        assert_eq!(unescape_systemd_quoted(exec_inner, false), exe.to_str().unwrap());

        // Windows .cmd rejects embedded quotes and round-trips `%` and `$`.
        assert!(render_windows_cmd(exe, home).is_err());
        let win_ok = render_windows_cmd(
            Path::new(r"C:\Program Files\OpenIDEA\open%idea$1.exe"),
            Path::new(r"C:\Users\dev&co\100%data$dir"),
        )
        .unwrap();
        assert!(win_ok.contains("100%%data$dir"));
        assert!(win_ok.contains("open%%idea$1.exe"));

        // Line breaks, NULs, and relative paths are rejected across all platforms.
        assert!(render_systemd_unit(Path::new("/opt/openidea\nExecStart=/bin/sh"), home).is_err());
        assert!(render_systemd_unit(exe, Path::new("/home/user\r\nBad=1")).is_err());
        assert!(render_systemd_unit(Path::new("relative/openidea"), home).is_err());
        assert!(render_macos_plist(Path::new("/Applications/OpenIDEA\nBad"), home).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn systemd_unit_rejects_non_utf8_paths() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;
        let bad = Path::new(OsStr::from_bytes(b"/tmp/openidea-\xff"));
        assert!(render_systemd_unit(bad, Path::new("/tmp/home")).is_err());
    }

    #[test]
    fn boot_service_checks_real_registration_retries_unchanged_file_and_stops_on_disable() {
        let tmp = tempfile::tempdir().unwrap();
        let mgr = BootServiceManager::with_override_dir(Some(tmp.path().join("units")));
        mgr.set_executable_override(Some(PathBuf::from("/usr/local/bin/openidea-server")));

        let enabled = Arc::new(AtomicBool::new(false));
        let active = Arc::new(AtomicBool::new(false));
        let fail_next_enable = Arc::new(AtomicBool::new(true));
        let fail_next_disable = Arc::new(AtomicBool::new(true));
        let disable_now_calls = Arc::new(AtomicUsize::new(0));

        let enabled_c = enabled.clone();
        let active_c = active.clone();
        let fail_en_c = fail_next_enable.clone();
        let fail_dis_c = fail_next_disable.clone();
        let dis_calls_c = disable_now_calls.clone();

        mgr.set_command_runner_for_test(
            ServicePlatform::Linux,
            Some(Arc::new(move |prog, args| {
                assert_eq!(prog, "systemctl");
                match args {
                    ["--user", "is-enabled", u] if *u == SYSTEMD_UNIT_NAME => {
                        if enabled_c.load(Ordering::Acquire) {
                            Ok((0, "enabled\n".into(), String::new()))
                        } else {
                            Ok((1, "disabled\n".into(), String::new()))
                        }
                    }
                    ["--user", "is-active", u] if *u == SYSTEMD_UNIT_NAME => {
                        if active_c.load(Ordering::Acquire) {
                            Ok((0, "active\n".into(), String::new()))
                        } else {
                            Ok((3, "inactive\n".into(), String::new()))
                        }
                    }
                    ["--user", "daemon-reload"] => Ok((0, String::new(), String::new())),
                    ["--user", "enable", u] if *u == SYSTEMD_UNIT_NAME => {
                        if fail_en_c.swap(false, Ordering::AcqRel) {
                            Ok((1, String::new(), "dbus unavailable".into()))
                        } else {
                            enabled_c.store(true, Ordering::Release);
                            active_c.store(true, Ordering::Release);
                            Ok((0, String::new(), String::new()))
                        }
                    }
                    ["--user", "disable", "--now", u] if *u == SYSTEMD_UNIT_NAME => {
                        dis_calls_c.fetch_add(1, Ordering::AcqRel);
                        if fail_dis_c.swap(false, Ordering::AcqRel) {
                            Ok((1, String::new(), "unit busy".into()))
                        } else {
                            enabled_c.store(false, Ordering::Release);
                            active_c.store(false, Ordering::Release);
                            Ok((0, String::new(), String::new()))
                        }
                    }
                    other => panic!("unexpected systemctl args: {other:?}"),
                }
            })),
        );

        let home = tmp.path();
        let data = tmp.path().join("data");
        std::fs::create_dir_all(&data).unwrap();

        // 1. First sync writes the unit file, `systemctl enable` fails -> returns Err and status is NOT registered
        //    even though the unit file already exists on disk!
        assert!(mgr.sync(Some(home), &data, true).is_err());
        let st_failed = mgr.status(Some(home), true);
        assert!(!st_failed.registered, "file exists alone must not report registered when systemctl failed");
        assert!(st_failed.error.as_deref().unwrap_or_default().contains("dbus unavailable"));

        // 2. Second sync with identical parameters (unchanged file on disk!) retries `systemctl enable` and succeeds.
        let st_ok = mgr.sync(Some(home), &data, true).unwrap();
        assert!(st_ok.registered);
        assert!(st_ok.error.is_none());

        // 3. Disabling when `systemctl disable --now` fails preserves the unit file and retryability.
        assert!(mgr.sync(Some(home), &data, false).is_err());
        assert!(mgr.service_file_path(Some(home)).unwrap().is_file(), "unit file kept so unregister can retry");
        assert!(mgr.status(Some(home), true).registered);

        // 4. Retrying disable runs `systemctl --user disable --now` (stopping the worker), removes the file, and clears status.
        let st_off = mgr.sync(Some(home), &data, false).unwrap();
        assert!(!st_off.registered);
        assert!(!active.load(Ordering::Acquire), "running worker stopped on disable");
        assert_eq!(disable_now_calls.load(Ordering::Acquire), 2);
        assert!(!mgr.service_file_path(Some(home)).unwrap().exists());

        // 5. Unknown OS query status (e.g. D-Bus unreachable) MUST NOT treat worker as absent or delete unit file!
        let status_unknown = Arc::new(AtomicBool::new(false));
        let status_unknown_c = status_unknown.clone();
        let macos_loaded = Arc::new(AtomicBool::new(false));
        let macos_loaded_c = macos_loaded.clone();
        mgr.set_command_runner_for_test(
            ServicePlatform::Macos,
            Some(Arc::new(move |prog, args| {
                assert_eq!(prog, "launchctl");
                match args {
                    ["print", _] => {
                        if status_unknown_c.load(Ordering::Acquire) {
                            Ok((1, String::new(), "IPC transport error".into()))
                        } else if macos_loaded_c.load(Ordering::Acquire) {
                            Ok((0, "state = running\n".into(), String::new()))
                        } else {
                            Ok((113, String::new(), "Could not find service\n".into()))
                        }
                    }
                    ["bootstrap", _, _] => {
                        macos_loaded_c.store(true, Ordering::Release);
                        Ok((0, String::new(), String::new()))
                    }
                    ["bootout", _] => {
                        macos_loaded_c.store(false, Ordering::Release);
                        Ok((0, String::new(), String::new()))
                    }
                    other => panic!("unexpected launchctl args: {other:?}"),
                }
            })),
        );
        mgr.sync(Some(home), &data, true).unwrap();
        let plist_path = mgr.service_file_path(Some(home)).unwrap();
        assert!(plist_path.is_file());

        // Simulate transient launchd query failure on disable -> keeps plist file on disk for retry!
        status_unknown.store(true, Ordering::Release);
        assert!(mgr.sync(Some(home), &data, false).is_err());
        assert!(plist_path.is_file(), "plist must be preserved when OS status is unknown");
        assert!(macos_loaded.load(Ordering::Acquire));

        // Restore launchd query -> retry succeeds, unloads worker, and deletes plist!
        status_unknown.store(false, Ordering::Release);
        mgr.sync(Some(home), &data, false).unwrap();
        assert!(!macos_loaded.load(Ordering::Acquire));
        assert!(!plist_path.exists());
    }
}
