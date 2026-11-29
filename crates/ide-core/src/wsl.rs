//! Projects that live inside a WSL distro are reached from Windows through the
//! `\\wsl.localhost\<distro>` (or legacy `\\wsl$\<distro>`) share.

use std::path::Path;

/// The WSL launcher on Windows.
pub const EXE: &str = "wsl.exe";

/// A location inside a WSL distro.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WslPath {
    pub distro: String,
    /// Absolute Linux path, e.g. `/home/me/app`.
    pub path: String,
}

/// Splits a WSL share path into distro and Linux path. Pure string work, so it
/// accepts every spelling the UI and the OS produce: `\\wsl.localhost\X\a`,
/// `//wsl$/X/a` and the verbatim `\\?\UNC\wsl.localhost\X\a`.
pub fn parse(path: &Path) -> Option<WslPath> {
    let s = path.to_string_lossy().replace('\\', "/");
    let s = match s.strip_prefix("//?/UNC/") {
        Some(rest) => format!("//{rest}"),
        None => s,
    };
    let rest = s.strip_prefix("//")?;
    let (host, rest) = rest.split_once('/')?;
    if !host.eq_ignore_ascii_case("wsl.localhost") && !host.eq_ignore_ascii_case("wsl$") {
        return None;
    }
    let (distro, tail) = rest.split_once('/').unwrap_or((rest, ""));
    if distro.is_empty() {
        return None;
    }
    Some(WslPath { distro: distro.to_owned(), path: format!("/{}", tail.trim_end_matches('/')) })
}

/// The Linux path of a Windows path seen from `distro`: `C:\a` → `/mnt/c/a`,
/// `\\wsl.localhost\<distro>\a` → `/a`. `None` for another distro's share, other network
/// shares and relative paths.
///
/// Drives are assumed under WSL's default automount root, `/mnt`. A distribution whose
/// `/etc/wsl.conf` moves it (`[automount] root = /windir/`) is not read: there the run
/// target's "Project folder in WSL" setting names the project's folder instead.
pub fn linux_path(path: &Path, distro: &str) -> Option<String> {
    if let Some(w) = parse(path) {
        return w.distro.eq_ignore_ascii_case(distro).then_some(w.path);
    }
    let s = path.to_string_lossy().replace('\\', "/");
    let s = s.strip_prefix("//?/").unwrap_or(&s);
    let mut chars = s.chars();
    let drive = chars.next().filter(char::is_ascii_alphabetic)?;
    let rest = chars.as_str().strip_prefix(':')?;
    if !(rest.is_empty() || rest.starts_with('/')) {
        return None;
    }
    Some(format!("/mnt/{}{}", drive.to_ascii_lowercase(), rest.trim_end_matches('/')))
}

/// A distro name `wsl.exe -d` can be given safely: Windows creates them from letters, digits,
/// `.`, `_` and `-`. A leading `-` would be read as an option, so it is refused too.
pub fn is_valid_distro(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('-')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Text of `wsl.exe`'s own output: UTF-16LE (with or without BOM) for its management commands
/// and its error messages, UTF-8 for what a command inside the distro prints.
pub fn decode_output(raw: &[u8]) -> String {
    if raw.starts_with(&[0xff, 0xfe]) || raw.get(1) == Some(&0) {
        let units: Vec<u16> = raw.as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes(*c)).collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(raw).into_owned()
    }
}

/// Distro names from the output of `wsl.exe -l -q`. That output is UTF-16LE (UTF-8 when
/// `WSL_UTF8=1`), one name per line; names that fail [`is_valid_distro`] are dropped, which also
/// removes the localized "no installed distributions" message `wsl.exe` prints when there are none.
pub fn parse_distro_list(raw: &[u8]) -> Vec<String> {
    let text = decode_output(raw);
    let mut names: Vec<String> = Vec::new();
    for line in text.lines() {
        let name = line.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if is_valid_distro(name) && !names.iter().any(|n| n == name) {
            names.push(name.to_owned());
        }
    }
    names
}

/// Installed WSL distros. Empty off Windows, when WSL is not installed or when `wsl.exe` fails.
pub fn list_distros() -> Vec<String> {
    #[cfg(windows)]
    {
        let mut cmd = std::process::Command::new(EXE);
        cmd.args(["-l", "-q"]);
        crate::process::prepare(&mut cmd);
        match cmd.output() {
            Ok(out) if out.status.success() => parse_distro_list(&out.stdout),
            _ => Vec::new(),
        }
    }
    #[cfg(not(windows))]
    Vec::new()
}

/// Where this machine reads `distro`'s file system.
pub fn share_root(distro: &str) -> std::path::PathBuf {
    format!(r"\\wsl.localhost\{distro}").into()
}

/// The names of a Linux path, `.` dropped and `..` taking the name before it. `None` when a
/// `..` would go above the path's start (`/../etc`).
pub fn path_parts(linux: &str) -> Option<Vec<&str>> {
    let mut parts: Vec<&str> = Vec::new();
    for c in linux.split('/').filter(|c| !c.is_empty() && *c != ".") {
        if c == ".." {
            parts.pop()?;
        } else {
            parts.push(c);
        }
    }
    Some(parts)
}

/// Where this machine reads the absolute path `linux` of `distro`: a drive mounted at
/// `/mnt/<drive>` is read directly, anything else through [`share_root`]. `None` when a `..`
/// would go above the drive or the distribution's root.
pub fn windows_path(linux: &str, distro: &str) -> Option<std::path::PathBuf> {
    let parts = path_parts(linux)?;
    if let ["mnt", drive, rest @ ..] = parts.as_slice()
        && drive.chars().count() == 1
        && drive.chars().all(|c| c.is_ascii_alphabetic())
    {
        let base = std::path::PathBuf::from(format!("{}:\\", drive.to_ascii_uppercase()));
        return Some(rest.iter().fold(base, |p, c| p.join(c)));
    }
    Some(parts.iter().fold(share_root(distro), |p, c| p.join(c)))
}

/// The path in `distro` of `path` on this machine, as the distribution's own `wslpath -u`
/// gives it (it follows `/etc/wsl.conf`'s automount root); `None` when that fails.
pub fn wslpath(distro: &str, path: &Path) -> Option<String> {
    let out = exec(distro, &["wslpath", "-u", &path.to_string_lossy()], std::time::Duration::from_secs(30)).ok()?;
    Some(out.trim().to_owned()).filter(|p| p.starts_with('/'))
}

/// Runs `args` in `distro` without its shell and returns the standard output; a failed
/// run is an error with its output. `wsl.exe`'s own messages are UTF-16: their NULs go.
pub fn exec(distro: &str, args: &[&str], timeout: std::time::Duration) -> crate::IdeResult<String> {
    use crate::cli_process::{CliTool, Decoding};
    if !is_valid_distro(distro) {
        return Err(crate::IdeError::invalid(format!("'{distro}' is not a WSL distribution name")));
    }
    let mut cmd = std::process::Command::new(EXE);
    cmd.args(["-d", distro, "--exec"]).args(args);
    let out = CliTool::new(EXE, Decoding::Utf8Lossy).run(cmd, timeout, None)?;
    let (stdout, stderr) = (out.stdout.replace('\0', ""), out.stderr.replace('\0', ""));
    if out.success {
        return Ok(stdout);
    }
    let detail = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
    Err(crate::IdeError::internal(format!("{EXE} -d {distro} --exec {}: {detail}", args.first().unwrap_or(&""))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> Option<(String, String)> {
        parse(Path::new(s)).map(|w| (w.distro, w.path))
    }

    #[test]
    fn every_spelling_of_the_share_is_recognised() {
        let want = Some(("Ubuntu-24.04".to_owned(), "/home/me/app".to_owned()));
        assert_eq!(p(r"\\wsl.localhost\Ubuntu-24.04\home\me\app"), want);
        assert_eq!(p("//wsl.localhost/Ubuntu-24.04/home/me/app"), want);
        assert_eq!(p(r"\\wsl$\Ubuntu-24.04\home\me\app\"), want);
        assert_eq!(p(r"\\?\UNC\WSL.LOCALHOST\Ubuntu-24.04\home\me\app"), want);
    }

    #[test]
    fn windows_paths_map_onto_the_distro() {
        let l = |s: &str| linux_path(Path::new(s), "Ubuntu");
        assert_eq!(l(r"C:\Users\me\app"), Some("/mnt/c/Users/me/app".into()));
        assert_eq!(l(r"D:\"), Some("/mnt/d".into()));
        assert_eq!(l("e:/work/x/"), Some("/mnt/e/work/x".into()));
        assert_eq!(l(r"\\?\C:\proj"), Some("/mnt/c/proj".into()));
        assert_eq!(l(r"\\wsl.localhost\ubuntu\home\me"), Some("/home/me".into()));
        assert_eq!(l(r"\\wsl$\Debian\home\me"), None);
        assert_eq!(l(r"\\server\share\a"), None);
        assert_eq!(l(r"C:relative"), None);
        assert_eq!(l("app"), None);
        assert_eq!(l("/home/me"), None);
    }

    #[test]
    fn distro_root_and_foreign_paths() {
        assert_eq!(p(r"\\wsl.localhost\Debian"), Some(("Debian".to_owned(), "/".to_owned())));
        assert_eq!(p(r"\\server\share\a"), None);
        assert_eq!(p(r"\\wsl.localhost\"), None);
        assert_eq!(p("C:/Users/me"), None);
        assert_eq!(p("/home/me"), None);
    }

    fn utf16(s: &str) -> Vec<u8> {
        std::iter::once(0xfeffu16).chain(s.encode_utf16()).flat_map(u16::to_le_bytes).collect()
    }

    #[test]
    fn distro_list_is_decoded_from_utf16_and_utf8() {
        let want = vec!["Ubuntu-24.04".to_owned(), "Debian".to_owned()];
        assert_eq!(parse_distro_list(&utf16("Ubuntu-24.04\r\nDebian\r\n\r\n")), want);
        assert_eq!(parse_distro_list(b"Ubuntu-24.04\nDebian\nDebian\n"), want);
        assert!(
            parse_distro_list(&utf16("Windows Subsystem for Linux has no installed distributions.\r\n")).is_empty()
        );
        assert!(parse_distro_list(b"").is_empty());
    }

    #[test]
    fn linux_paths_are_read_on_their_drive_or_through_the_share() {
        use std::path::PathBuf;
        assert_eq!(windows_path("/mnt/d/lib/../x.py", "U"), Some(PathBuf::from("D:\\").join("x.py")));
        assert_eq!(windows_path("/usr/lib/a.py", "U"), Some(share_root("U").join("usr").join("lib").join("a.py")));
        assert_eq!(windows_path("/mnt/wsl/x", "U"), Some(share_root("U").join("mnt").join("wsl").join("x")));
        assert_eq!(windows_path("/mnt/é/x", "U"), Some(share_root("U").join("mnt").join("é").join("x")));
    }

    #[test]
    fn a_path_climbing_above_its_root_is_refused() {
        assert_eq!(path_parts("/a/./b/../c"), Some(vec!["a", "c"]));
        assert_eq!(path_parts("/a/.."), Some(vec![]));
        assert_eq!(path_parts("/../etc/passwd"), None);
        assert_eq!(path_parts("/a/../../etc"), None);
        assert_eq!(windows_path("/../etc/passwd", "U"), None);
        assert_eq!(windows_path("/mnt/c/../../x", "U"), Some(share_root("U").join("x")), "up to the root, not above");
        assert_eq!(windows_path("/mnt/c/../../../x", "U"), None);
    }

    #[test]
    fn distro_names_cannot_smuggle_options_or_paths() {
        for bad in ["", "-d", "--exec", "a b", "a/b", r"a\b", "a;b", "a$(x)", "a\"b"] {
            assert!(!is_valid_distro(bad), "{bad}");
        }
        assert!(is_valid_distro("Ubuntu-22.04") && is_valid_distro("docker_desktop"));
    }
}
