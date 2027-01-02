//! Installing `openidea-server` where a shell runs but no SSH session reaches: a WSL distribution
//! or a container. Only fixed scripts; every value is a positional argument.

use ide_core::{IdeError, IdeResult};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt};

/// Under the remote home: where the server builds are kept, one folder per version.
pub const SERVER_DIR: &str = ".openidea/server";

/// File name of the server binary on every host.
pub const SERVER_BIN: &str = "openidea-server";

/// Printed before a probe's answer: shell start-up files and `wsl.exe` may print first.
pub const PROBE_MARK: &str = "__OPENIDEA_PROBE__";

/// The longest line [`marked`] is used for: nobody writes a longer one, [`next_marked`] reads no more.
pub const LONGEST_MARKED: usize = 64 * 1024;

/// Words of `openidea-server` on a line of their own. The login shell may have printed before, with
/// or without a line end.
pub fn marked(text: &str) -> String {
    format!("\n{PROBE_MARK}{text}\n")
}

/// The next [`marked`] text in `output`, `None` at its end. Other lines go to `other`, longer ones in
/// parts; what follows the marked line stays in `output`.
pub async fn next_marked(output: &mut (impl AsyncBufRead + Unpin), mut other: impl FnMut(&str)) -> Option<String> {
    loop {
        let mut line = Vec::new();
        let read = (&mut *output).take(LONGEST_MARKED as u64).read_until(b'\n', &mut line).await.ok()?;
        let line = String::from_utf8_lossy(&line);
        match line.trim().strip_prefix(PROBE_MARK) {
            _ if read == 0 => return None,
            Some(text) => return Some(text.to_owned()),
            None => other(line.trim()),
        }
    }
}

/// What the probe learned about a distro.
#[derive(Debug, PartialEq, Eq)]
pub struct Probe {
    pub home: String,
    /// `uname -sm`.
    pub uname: String,
    /// Installed builds of this version (paths of `openidea-server`).
    pub installed: Vec<String>,
}

/// Prints [`PROBE_MARK`], `$HOME`, `uname -sm` and the installed builds of version `$1`.
pub fn probe_script() -> String {
    format!(
        r#"echo {PROBE_MARK}; echo "$HOME"; uname -sm; ls -d "$HOME/{SERVER_DIR}/$1"/*/{SERVER_BIN} 2>/dev/null; true"#
    )
}

/// Splits the probe output (after its marker) into [`Probe`].
pub fn parse_probe(text: &str) -> IdeResult<Probe> {
    // Between markers: `wsl.exe` may print notices to stdout before the script runs.
    let text = text.split_once(PROBE_MARK).map_or("", |(_, rest)| rest);
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    let home = lines.next().unwrap_or_default().to_owned();
    // The path is spliced into nothing, but it must be one clean absolute path.
    if !home.starts_with('/') || home.chars().any(char::is_control) {
        return Err(IdeError::unavailable("cannot find the user's home directory"));
    }
    let uname = lines.next().unwrap_or_default().to_owned();
    Ok(Probe { home, uname, installed: lines.map(str::to_owned).collect() })
}

/// Where the builds of `version` live in a distro whose home is `home`.
pub fn version_dir(home: &str, version: &str) -> String {
    format!("{}/{SERVER_DIR}/{version}", home.trim_end_matches('/'))
}

/// Reads the server from stdin into `$1/openidea-server` and removes the builds of version folder
/// `$2` other than `$3`. Per install file: another window may be installing the same build.
pub fn install_script() -> String {
    format!(
        r#"set -e; mkdir -p "$1"; p="$1/{SERVER_BIN}.part.$$"; trap 'rm -f "$p"' EXIT; cat > "$p"; chmod 755 "$p"; mv -f "$p" "$1/{SERVER_BIN}"; find "$2" -mindepth 1 -maxdepth 1 ! -name "$3" -exec rm -rf {{}} +"#
    )
}

/// `uname -sm` → (`linux` | `macos`, `x86_64` | `aarch64`), as Rust names them.
pub fn platform(uname: &str) -> (String, String) {
    let mut parts = uname.split_whitespace();
    let os = match parts.next().unwrap_or_default().to_ascii_lowercase().as_str() {
        "darwin" => "macos".to_owned(),
        other => other.to_owned(),
    };
    let arch = match parts.next().unwrap_or_default() {
        "arm64" => "aarch64".to_owned(),
        "amd64" => "x86_64".to_owned(),
        other => other.to_owned(),
    };
    (os, arch)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOME: &str = "/home/me";
    const UNAME: &str = "Linux x86_64";

    #[test]
    fn probe_output_is_read_after_the_marker() {
        let installed = format!("{}/ab/{SERVER_BIN}", version_dir(HOME, "1"));
        let text = format!("wsl: notice\n{PROBE_MARK}\n{HOME}\n{UNAME}\n{installed}\n");
        let p = parse_probe(&text).unwrap();
        assert_eq!(p, Probe { home: HOME.into(), uname: UNAME.into(), installed: vec![installed] });
    }

    #[test]
    fn a_probe_without_a_clean_home_is_refused() {
        assert!(parse_probe(&format!("{HOME}\n{UNAME}\n")).is_err(), "no marker");
        assert!(parse_probe(&format!("{PROBE_MARK}\nrelative\n{UNAME}\n")).is_err());
        assert!(parse_probe(&format!("{PROBE_MARK}\n")).is_err());
    }

    #[test]
    fn version_dir_ignores_a_trailing_slash() {
        assert_eq!(version_dir(&format!("{HOME}/"), "1.2.3"), format!("{HOME}/{SERVER_DIR}/1.2.3"));
    }
}
