//! Per-user OS boot / login service registration for `openidea-server --serve`
//! (idle-lightweight iroh P2P host daemon: zero projects or LSPs started until a client connects).

use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const SERVER_SERVICE_LABEL: &str = "ai.l0ng.openidea.server";
pub const SERVER_SYSTEMD_UNIT: &str = "openidea-server.service";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ServerPlatform {
    Macos,
    Linux,
    Windows,
    Other,
}

impl ServerPlatform {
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

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ServerServiceStatus {
    pub platform: ServerPlatform,
    pub supported: bool,
    pub installed: bool,
    pub running: bool,
    pub unit_path: Option<String>,
    pub linux_linger_enabled: Option<bool>,
    pub hint: Option<String>,
}

fn validate_path<'a>(path: &'a Path, label: &str) -> IdeResult<&'a str> {
    let s = path.to_str().ok_or_else(|| IdeError::invalid(format!("{label} path is not valid UTF-8")))?;
    if s.is_empty() {
        return Err(IdeError::invalid(format!("{label} path cannot be empty")));
    }
    let has_root = path.is_absolute() || s.starts_with('/') || (s.len() >= 3 && s.as_bytes()[1] == b':');
    if !has_root {
        return Err(IdeError::invalid(format!("{label} path must be absolute: {s}")));
    }
    if s.chars().any(char::is_control) {
        return Err(IdeError::invalid(format!("{label} path contains control characters")));
    }
    Ok(s)
}

fn systemd_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%")
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

pub fn render_systemd_unit(exe: &Path, base_dir: &Path) -> IdeResult<String> {
    let exe_str = systemd_escape(validate_path(exe, "server executable")?);
    let home_str = systemd_escape(validate_path(base_dir, "server home")?);
    Ok(format!(
        "[Unit]\n\
         Description=OpenIDEA Remote P2P Host Server\n\
         After=network-online.target\n\
         Wants=network-online.target\n\
         \n\
         [Service]\n\
         Type=simple\n\
         Environment=\"OPENIDEA_SERVER_HOME={home_str}\"\n\
         ExecStart=\"{exe_str}\" --serve\n\
         Restart=on-failure\n\
         RestartSec=5\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    ))
}

pub fn render_macos_plist(exe: &Path, base_dir: &Path) -> IdeResult<String> {
    let exe_esc = xml_escape(validate_path(exe, "server executable")?);
    let home_esc = xml_escape(validate_path(base_dir, "server home")?);
    let log_path = base_dir.join("logs").join("server-service.log");
    let log_esc = xml_escape(validate_path(&log_path, "server log")?);
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{SERVER_SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe_esc}</string>
    <string>--serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>OPENIDEA_SERVER_HOME</key>
    <string>{home_esc}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{log_esc}</string>
  <key>StandardErrorPath</key>
  <string>{log_esc}</string>
</dict>
</plist>
"#
    ))
}

pub fn service_file_path(platform: ServerPlatform, home: &Path) -> Option<PathBuf> {
    match platform {
        ServerPlatform::Macos => Some(home.join("Library/LaunchAgents").join(format!("{SERVER_SERVICE_LABEL}.plist"))),
        ServerPlatform::Linux => Some(home.join(".config/systemd/user").join(SERVER_SYSTEMD_UNIT)),
        ServerPlatform::Windows | ServerPlatform::Other => None,
    }
}

fn linux_has_systemd() -> bool {
    Path::new("/run/systemd/system").is_dir()
}

fn linux_linger_enabled() -> bool {
    let Ok(user) = std::env::var("USER").or_else(|_| std::env::var("LOGNAME")) else {
        return false;
    };
    !user.is_empty() && Path::new("/var/lib/systemd/linger").join(user).exists()
}

fn run_cmd(prog: &str, args: &[&str]) -> IdeResult<(i32, String, String)> {
    let out = Command::new(prog)
        .args(args)
        .output()
        .map_err(|e| IdeError::new(ide_core::error::ErrorKind::Io, format!("cannot run {prog}: {e}")))?;
    Ok((
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

#[cfg(target_os = "macos")]
fn launchd_domain() -> String {
    format!("gui/{}", rustix::process::getuid().as_raw())
}

pub fn install(exe: &Path, base_dir: &Path, home: &Path, start_now: bool) -> IdeResult<ServerServiceStatus> {
    let platform = ServerPlatform::host();
    if platform == ServerPlatform::Windows {
        return Err(IdeError::unavailable(
            "The background --serve boot service is currently supported on Linux and macOS only.",
        ));
    }
    if platform == ServerPlatform::Linux && !linux_has_systemd() {
        return Ok(ServerServiceStatus {
            platform,
            supported: false,
            installed: false,
            running: false,
            unit_path: None,
            linux_linger_enabled: None,
            hint: Some(format!(
                "systemd is not running (container/sandbox environment). Start automatically from your container/Coder startup script with:\n  \"{}\" --serve",
                exe.display()
            )),
        });
    }
    let Some(unit_path) = service_file_path(platform, home) else {
        return Err(IdeError::unavailable("boot service installation is not supported on this platform"));
    };
    if let Some(parent) = unit_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            IdeError::new(ide_core::error::ErrorKind::Io, format!("cannot create {}: {e}", parent.display()))
        })?;
    }
    let _ = std::fs::create_dir_all(base_dir.join("logs"));

    let content = match platform {
        ServerPlatform::Macos => render_macos_plist(exe, base_dir)?,
        ServerPlatform::Linux => render_systemd_unit(exe, base_dir)?,
        ServerPlatform::Windows | ServerPlatform::Other => unreachable!(),
    };
    std::fs::write(&unit_path, content).map_err(|e| {
        IdeError::new(ide_core::error::ErrorKind::Io, format!("cannot write {}: {e}", unit_path.display()))
    })?;

    // Hand off an idle detached daemon (e.g. spawned by `openidea-server pair`) before starting
    // the managed OS service so `--serve` doesn't collide on the host socket. If an active
    // session is already running (or `start_now == false`), enable the unit for next login/boot
    // without disturbing active terminals or projects.
    #[cfg(unix)]
    let can_start_now =
        if start_now { crate::daemon::handoff_idle_host(base_dir).map_err(IdeError::unavailable)? } else { false };
    #[cfg(not(unix))]
    let can_start_now = start_now;

    match platform {
        ServerPlatform::Linux => {
            let (code, _, err) = run_cmd("systemctl", &["--user", "daemon-reload"])?;
            if code != 0 {
                return Err(IdeError::unavailable(format!("systemctl daemon-reload failed: {}", err.trim())));
            }
            let args: &[&str] = if can_start_now {
                &["--user", "enable", "--now", SERVER_SYSTEMD_UNIT]
            } else {
                &["--user", "enable", SERVER_SYSTEMD_UNIT]
            };
            let (code, _, err) = run_cmd("systemctl", args)?;
            if code != 0 {
                return Err(IdeError::unavailable(format!("systemctl enable failed: {}", err.trim())));
            }
        }
        #[cfg(target_os = "macos")]
        ServerPlatform::Macos if can_start_now => {
            let domain = launchd_domain();
            let target = format!("{domain}/{SERVER_SERVICE_LABEL}");
            let _ = run_cmd("launchctl", &["bootout", &target]);
            let unit_s = unit_path.to_string_lossy().into_owned();
            let (code, _, err) = run_cmd("launchctl", &["bootstrap", &domain, &unit_s])?;
            if code != 0 {
                return Err(IdeError::unavailable(format!("launchctl bootstrap failed: {}", err.trim())));
            }
            let _ = run_cmd("launchctl", &["kickstart", "-k", &target]);
        }
        _ => {}
    }

    let mut st = status(exe, home)?;
    if !can_start_now {
        let deferred = format!(
            "Boot service registered at {}. An active openidea-server session is currently running in standby; the OS service will take over automatically after the next restart or reboot.",
            unit_path.display()
        );
        st.hint = Some(match st.hint {
            Some(existing) => format!("{deferred}\n{existing}"),
            None => deferred,
        });
    }
    Ok(st)
}

pub fn uninstall(exe: &Path, home: &Path, stop_now: bool) -> IdeResult<ServerServiceStatus> {
    let platform = ServerPlatform::host();
    let Some(unit_path) = service_file_path(platform, home) else {
        return Ok(ServerServiceStatus {
            platform,
            supported: false,
            installed: false,
            running: false,
            unit_path: None,
            linux_linger_enabled: None,
            hint: None,
        });
    };

    match platform {
        ServerPlatform::Linux if linux_has_systemd() => {
            if stop_now {
                let args: &[&str] = if unit_path.exists() {
                    &["--user", "disable", "--now", SERVER_SYSTEMD_UNIT]
                } else {
                    // Unit file may already have been removed by an earlier non-stopping RPC
                    // uninstall while the managed daemon stayed alive; stop the loaded unit too.
                    &["--user", "stop", SERVER_SYSTEMD_UNIT]
                };
                let (code, _, err) = run_cmd("systemctl", args)?;
                let lower = err.to_ascii_lowercase();
                let missing = lower.contains("does not exist") || lower.contains("not loaded");
                if code != 0 && !missing {
                    return Err(IdeError::unavailable(format!("systemctl stop/disable failed: {}", err.trim())));
                }
            } else if unit_path.exists() {
                let (code, _, err) = run_cmd("systemctl", &["--user", "disable", SERVER_SYSTEMD_UNIT])?;
                let lower = err.to_ascii_lowercase();
                let missing = lower.contains("does not exist") || lower.contains("not loaded");
                if code != 0 && !missing {
                    return Err(IdeError::unavailable(format!("systemctl disable failed: {}", err.trim())));
                }
            }
            if unit_path.exists() {
                std::fs::remove_file(&unit_path).map_err(|e| {
                    IdeError::new(ide_core::error::ErrorKind::Io, format!("cannot remove {}: {e}", unit_path.display()))
                })?;
                let _ = run_cmd("systemctl", &["--user", "daemon-reload"]);
            }
        }
        #[cfg(target_os = "macos")]
        ServerPlatform::Macos => {
            if stop_now {
                let target = format!("{}/{SERVER_SERVICE_LABEL}", launchd_domain());
                let (code, _, err) = run_cmd("launchctl", &["bootout", &target])?;
                let lower = err.to_ascii_lowercase();
                let missing = lower.contains("could not find service") || lower.contains("no such process");
                if code != 0 && !missing {
                    return Err(IdeError::unavailable(format!("launchctl bootout failed: {}", err.trim())));
                }
            }
            if unit_path.exists() {
                std::fs::remove_file(&unit_path).map_err(|e| {
                    IdeError::new(ide_core::error::ErrorKind::Io, format!("cannot remove {}: {e}", unit_path.display()))
                })?;
            }
        }
        _ => {
            let _ = std::fs::remove_file(&unit_path);
        }
    }

    status(exe, home)
}

pub fn status(exe: &Path, home: &Path) -> IdeResult<ServerServiceStatus> {
    let platform = ServerPlatform::host();
    if platform == ServerPlatform::Linux && !linux_has_systemd() {
        return Ok(ServerServiceStatus {
            platform,
            supported: false,
            installed: false,
            running: false,
            unit_path: None,
            linux_linger_enabled: None,
            hint: Some(format!(
                "systemd is not running in this environment. Launch \"{}\" --serve from your container startup script.",
                exe.display()
            )),
        });
    }
    let unit_path = service_file_path(platform, home);
    let installed = unit_path.as_ref().is_some_and(|p| p.exists());
    let running = match platform {
        ServerPlatform::Linux => run_cmd("systemctl", &["--user", "is-active", SERVER_SYSTEMD_UNIT])
            .map(|(code, out, _)| code == 0 && out.trim() == "active")
            .unwrap_or(false),
        #[cfg(target_os = "macos")]
        ServerPlatform::Macos => {
            let target = format!("{}/{SERVER_SERVICE_LABEL}", launchd_domain());
            run_cmd("launchctl", &["print", &target]).map(|(code, _, _)| code == 0).unwrap_or(false)
        }
        _ => false,
    };
    let linger = (platform == ServerPlatform::Linux).then(linux_linger_enabled);
    let hint = if platform == ServerPlatform::Linux && linger == Some(false) {
        let user = std::env::var("USER").unwrap_or_else(|_| "$USER".into());
        Some(format!(
            "Linux linger is off; to auto-start on boot before SSH login, run:\n  sudo loginctl enable-linger {user}"
        ))
    } else {
        None
    };

    Ok(ServerServiceStatus {
        platform,
        supported: unit_path.is_some(),
        installed,
        running,
        unit_path: unit_path.map(|p| p.to_string_lossy().into_owned()),
        linux_linger_enabled: linger,
        hint,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_valid_systemd_unit_and_macos_plist_for_serve_mode() {
        let unit =
            render_systemd_unit(Path::new("/usr/local/bin/openidea-server"), Path::new("/home/dev/.openidea")).unwrap();
        assert!(unit.contains("ExecStart=\"/usr/local/bin/openidea-server\" --serve"));
        assert!(unit.contains("Environment=\"OPENIDEA_SERVER_HOME=/home/dev/.openidea\""));
        assert!(unit.contains("Restart=on-failure"));

        let plist = render_macos_plist(
            Path::new("/Users/dev/.openidea/bin/openidea-server"),
            Path::new("/Users/dev/.openidea"),
        )
        .unwrap();
        assert!(plist.contains(SERVER_SERVICE_LABEL));
        assert!(plist.contains("<string>--serve</string>"));
        assert!(plist.contains("<key>KeepAlive</key>"));
    }

    #[test]
    fn rejects_relative_and_control_char_paths() {
        assert!(render_systemd_unit(Path::new("relative/openidea-server"), Path::new("/tmp/oi")).is_err());
        assert!(render_systemd_unit(Path::new("/bin/openidea\nExecStart=/bin/sh"), Path::new("/tmp/oi")).is_err());
        assert!(render_macos_plist(Path::new("/bin/openidea"), Path::new("/tmp/bad\rpath")).is_err());
    }
}
