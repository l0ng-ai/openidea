//! Per-user OS login / boot service registration for `openidea-server --scheduler`
//! (or `<desktop-exe> --scheduler`).
//!
//! Lifecycle-gated: registered automatically when `autoStartService` is enabled and at least
//! one scheduled automation is active; unregistered when zero scheduled automations remain
//! enabled or `autoStartService` is turned off.

use ide_core::{IdeResult, IpcPath};
use parking_lot::{Mutex, RwLock};
use std::path::{Path, PathBuf};

pub const SERVICE_LABEL: &str = "ai.l0ng.openidea.scheduler";
const SYSTEMD_UNIT_NAME: &str = "openidea-scheduler.service";
const WINDOWS_SCRIPT_NAME: &str = "openidea-scheduler.cmd";
const OVERRIDE_ENV: &str = "OPENIDEA_BOOT_SERVICE_DIR";
const DISABLE_OS_CALLS_ENV: &str = "OPENIDEA_DISABLE_OS_SERVICE_CALLS";

#[derive(Default)]
pub struct BootServiceManager {
    sync_lock: Mutex<()>,
    override_dir: RwLock<Option<PathBuf>>,
    executable_override: RwLock<Option<PathBuf>>,
}

#[derive(Clone, Debug)]
pub struct BootServiceState {
    pub kind: String,
    pub registered: bool,
    pub path: Option<IpcPath>,
    pub linux_linger_enabled: Option<bool>,
}

impl BootServiceManager {
    pub fn with_override_dir(dir: Option<PathBuf>) -> Self {
        Self { sync_lock: Mutex::new(()), override_dir: RwLock::new(dir), executable_override: RwLock::new(None) }
    }

    pub fn set_override_dir(&self, dir: Option<PathBuf>) {
        *self.override_dir.write() = dir;
    }

    pub fn set_executable_override(&self, exe: Option<PathBuf>) {
        *self.executable_override.write() = exe;
    }

    fn effective_override_dir(&self) -> Option<PathBuf> {
        self.override_dir
            .read()
            .clone()
            .or_else(|| std::env::var_os(OVERRIDE_ENV).filter(|v| !v.is_empty()).map(PathBuf::from))
    }

    fn scheduler_executable(&self) -> Option<PathBuf> {
        self.executable_override.read().clone().or_else(|| std::env::current_exe().ok())
    }

    pub fn service_kind(remote: bool) -> &'static str {
        if remote && cfg!(target_os = "linux") {
            "systemdUser"
        } else if cfg!(target_os = "macos") {
            "launchAgent"
        } else if cfg!(target_os = "linux") {
            "systemdUser"
        } else if cfg!(target_os = "windows") {
            "windowsStartup"
        } else {
            "backgroundHost"
        }
    }

    pub fn service_file_path(&self, home_dir: Option<&Path>) -> Option<PathBuf> {
        if let Some(dir) = self.effective_override_dir() {
            let filename = if cfg!(target_os = "macos") {
                format!("{SERVICE_LABEL}.plist")
            } else if cfg!(target_os = "windows") {
                WINDOWS_SCRIPT_NAME.to_owned()
            } else {
                SYSTEMD_UNIT_NAME.to_owned()
            };
            return Some(dir.join(filename));
        }
        let home = home_dir?;
        if cfg!(target_os = "macos") {
            Some(home.join("Library").join("LaunchAgents").join(format!("{SERVICE_LABEL}.plist")))
        } else if cfg!(target_os = "linux") {
            Some(home.join(".config").join("systemd").join("user").join(SYSTEMD_UNIT_NAME))
        } else if cfg!(target_os = "windows") {
            let appdata =
                std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData").join("Roaming"));
            Some(
                appdata
                    .join("Microsoft")
                    .join("Windows")
                    .join("Start Menu")
                    .join("Programs")
                    .join("Startup")
                    .join(WINDOWS_SCRIPT_NAME),
            )
        } else {
            None
        }
    }

    pub fn status(&self, home_dir: Option<&Path>, remote: bool) -> BootServiceState {
        let path = self.service_file_path(home_dir);
        let registered = path.as_ref().is_some_and(|p| p.is_file());
        let linux_linger_enabled = if cfg!(target_os = "linux") { Some(check_linux_linger()) } else { None };
        BootServiceState {
            kind: Self::service_kind(remote).to_owned(),
            registered,
            path: path.map(IpcPath),
            linux_linger_enabled,
        }
    }

    /// Synchronizes the OS user service file to match `(should_register, data_dir)`.
    pub fn sync(&self, home_dir: Option<&Path>, base_dir: &Path, should_register: bool) -> IdeResult<BootServiceState> {
        let _guard = self.sync_lock.lock();
        let Some(target) = self.service_file_path(home_dir) else {
            return Ok(self.status(home_dir, false));
        };
        let sandboxed =
            self.effective_override_dir().is_some() || std::env::var_os(DISABLE_OS_CALLS_ENV).is_some_and(|v| v == "1");

        if should_register {
            if let Some(exe) = self.scheduler_executable() {
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let content = render_service_file(&exe, base_dir);
                let needs_write = std::fs::read_to_string(&target).ok().as_deref() != Some(content.as_str());
                if needs_write {
                    std::fs::write(&target, content.as_bytes())?;
                    if !sandboxed {
                        activate_os_service(&target);
                    }
                }
            }
        } else if target.exists() {
            if !sandboxed {
                deactivate_os_service(&target);
            }
            let _ = std::fs::remove_file(&target);
        }
        Ok(self.status(home_dir, false))
    }
}

pub fn render_service_file(exe: &Path, base_dir: &Path) -> String {
    if cfg!(target_os = "macos") {
        render_macos_plist(exe, base_dir)
    } else if cfg!(target_os = "windows") {
        render_windows_cmd(exe, base_dir)
    } else {
        render_systemd_unit(exe, base_dir)
    }
}

pub fn render_macos_plist(exe: &Path, base_dir: &Path) -> String {
    let exe_esc = xml_escape(&exe.to_string_lossy());
    let home_esc = xml_escape(&base_dir.to_string_lossy());
    let log_esc = xml_escape(&base_dir.join("logs").join("scheduler.log").to_string_lossy());
    format!(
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
    )
}

pub fn render_systemd_unit(exe: &Path, base_dir: &Path) -> String {
    let exe_str = systemd_escape(&exe.to_string_lossy());
    let home_str = systemd_escape(&base_dir.to_string_lossy());
    format!(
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
    )
}

pub fn render_windows_cmd(exe: &Path, base_dir: &Path) -> String {
    let home_esc = cmd_escape(&base_dir.to_string_lossy());
    let exe_esc = cmd_escape(&exe.to_string_lossy());
    format!("@echo off\r\nset \"OPENIDEA_SERVER_HOME={home_esc}\"\r\nstart \"\" /B \"{exe_esc}\" --scheduler\r\n")
}

fn systemd_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%").replace('$', "$$")
}

fn cmd_escape(s: &str) -> String {
    s.replace('%', "%%").replace('"', "")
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

fn activate_os_service(path: &Path) {
    #[cfg(target_os = "macos")]
    {
        let domain = format!("gui/{}", rustix::process::getuid().as_raw());
        let _ = std::process::Command::new("launchctl").args(["bootout", &domain]).arg(path).status();
        let _ = std::process::Command::new("launchctl").args(["bootstrap", &domain]).arg(path).status();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = path;
        let _ = std::process::Command::new("systemctl").args(["--user", "daemon-reload"]).status();
        let _ = std::process::Command::new("systemctl").args(["--user", "enable", SYSTEMD_UNIT_NAME]).status();
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = path;
}

fn deactivate_os_service(path: &Path) {
    #[cfg(target_os = "macos")]
    {
        let domain = format!("gui/{}", rustix::process::getuid().as_raw());
        let _ = std::process::Command::new("launchctl").args(["bootout", &domain]).arg(path).status();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = path;
        let _ = std::process::Command::new("systemctl").args(["--user", "disable", SYSTEMD_UNIT_NAME]).status();
        let _ = std::process::Command::new("systemctl").args(["--user", "daemon-reload"]).status();
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = path;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_templates_escape_special_characters() {
        let exe = Path::new("/opt/openidea$bin/open%idea");
        let home = Path::new("/Users/dev&co/100%data$dir");

        let plist = render_macos_plist(exe, home);
        assert!(plist.contains("dev&amp;co"));

        let unit = render_systemd_unit(exe, home);
        assert!(unit.contains("openidea$$bin/open%%idea"));
        assert!(unit.contains("100%%data$$dir"));

        let cmd = render_windows_cmd(exe, home);
        assert!(cmd.contains("100%%data$dir"));
        assert!(cmd.contains("open%%idea"));
    }
}
