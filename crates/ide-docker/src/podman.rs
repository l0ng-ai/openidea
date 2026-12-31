//! Podman's `{{json .}}` exposes raw types and field names. Its individual template
//! fields give the formatted values the Services parsers read from Docker.

use std::path::{Path, PathBuf};

/// A listening Docker socket takes precedence, even when it answers slowly.
/// On macOS podman-mac-helper links it to the user's own machine socket.
#[cfg(unix)]
fn docker_socket(path: &Path) -> bool {
    if cfg!(target_os = "macos")
        && let (Ok(target), Some(home)) = (path.read_link(), std::env::home_dir())
        && target.starts_with(home.join(".local/share/containers/podman/machine"))
    {
        return false;
    }
    std::os::unix::net::UnixStream::connect(path).is_ok()
}

/// Podman where no configured Docker endpoint takes precedence.
pub(super) fn find() -> Option<PathBuf> {
    let path = installed()?;
    #[cfg(unix)]
    if docker_socket(Path::new("/var/run/docker.sock")) {
        return None;
    }
    Some(path)
}

pub(super) fn installed() -> Option<PathBuf> {
    which::which("podman")
        .ok()
        .or_else(|| {
            let path = ide_core::process::host_var_os("PATH")?;
            which::which_in("podman", Some(path), ".").ok()
        })
        .or_else(|| {
            let paths: &[&str] = if cfg!(windows) {
                &[r"C:\Program Files\RedHat\Podman\podman.exe"]
            } else {
                &["/opt/podman/bin/podman", "/opt/homebrew/bin/podman", "/usr/local/bin/podman", "/usr/bin/podman"]
            };
            paths.iter().map(PathBuf::from).find(|p| p.is_file())
        })
}

/// Resolve a symlink or the podman-docker package's launcher without running it.
pub(super) fn alias(path: &Path) -> Option<PathBuf> {
    if ide_core::container::is_podman(path) {
        return Some(path.to_owned());
    }
    let target = ide_core::canonicalize(path).ok()?;
    if ide_core::container::is_podman(&target) {
        return Some(target);
    }
    if !cfg!(unix) || target.metadata().ok()?.len() > 4096 {
        return None;
    }
    let script = std::fs::read_to_string(target).ok()?;
    (script.contains("/etc/containers/nodocker") && script.trim_end().ends_with(r#"exec /usr/bin/podman "$@""#))
        .then(|| PathBuf::from("/usr/bin/podman"))
}

pub(super) fn template(args: &[&str]) -> Option<&'static str> {
    Some(match args {
        ["version", ..] => concat!(
            r#"{"Client":{"Version":{{json .Client.Version}}},"#,
            r#""Server":{"Version":{{if .Server}}{{json .Server.Version}}{{else}}{{json .Client.Version}}{{end}}}}"#,
        ),
        ["image", "ls", ..] => concat!(
            r#"{"ID":{{json .ID}},"Repository":{{json .Repository}},"Tag":{{json .Tag}},"#,
            r#""Size":{{json .Size}},"CreatedSince":{{json .CreatedSince}}}"#,
        ),
        ["network", "ls", ..] => concat!(
            r#"{"ID":{{json .ID}},"Name":{{json .Name}},"Driver":{{json .Driver}},"#,
            r#""CreatedAt":{{json .Created}},"IPv6":"{{.IPv6Enabled}}","Internal":"{{.Internal}}","Labels":{{json .Labels}}}"#,
        ),
        ["image", "history", ..] => concat!(
            r#"{"ID":{{json .ID}},"CreatedBy":{{json .CreatedBy}},"Size":{{json .Size}},"#,
            r#""CreatedSince":{{json .CreatedSince}},"CreatedAt":{{json .CreatedAt}},"Comment":{{json .Comment}}}"#,
        ),
        ["stats", ..] => concat!(
            r#"{"CPUPerc":{{json .CPUPerc}},"MemUsage":{{json .MemUsage}},"MemPerc":{{json .MemPerc}},"#,
            r#""NetIO":{{json .NetIO}},"BlockIO":{{json .BlockIO}},"PIDs":"{{.PIDs}}"}"#,
        ),
        ["info", ..] => {
            r#"{"NCPU":{{json .Host.CPUs}},"MemTotal":{{json .Host.MemTotal}},"OperatingSystem":{{json .Host.OS}}}"#
        }
        _ => return None,
    })
}

#[cfg(all(test, unix))]
#[test]
fn detects_docker_links_and_the_podman_docker_launcher() {
    let dir = tempfile::tempdir().unwrap();
    let docker = dir.path().join("docker");
    let podman = dir.path().join("podman");
    std::fs::write(&podman, "").unwrap();
    std::os::unix::fs::symlink(&podman, &docker).unwrap();
    assert_eq!(alias(&docker), Some(ide_core::canonicalize(&podman).unwrap()));
    std::fs::remove_file(&docker).unwrap();
    let launcher = "#!/bin/sh\n[ -e /etc/containers/nodocker ] || echo Podman >&2\nexec /usr/bin/podman \"$@\"";
    std::fs::write(&docker, launcher).unwrap();
    assert_eq!(alias(&docker).as_deref(), Some(Path::new("/usr/bin/podman")));
    std::fs::write(&docker, "#!/bin/sh\nexec /usr/local/bin/docker \"$@\"").unwrap();
    assert_eq!(alias(&docker), None);
}

#[cfg(all(test, unix))]
#[test]
fn a_listening_socket_takes_precedence_without_an_http_probe() {
    use std::os::unix::net::UnixListener;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("docker.sock");
    let listener = UnixListener::bind(&path).unwrap();
    assert!(docker_socket(&path));
    let (mut conn, _) = listener.accept().unwrap();
    assert_eq!(std::io::Read::read(&mut conn, &mut [0]).unwrap(), 0);
    drop(listener);
    assert!(!docker_socket(&path));
}
