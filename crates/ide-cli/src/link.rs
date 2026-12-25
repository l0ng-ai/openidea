//! Links that web pages and other apps open through the system, `openidea://open?file=<file>` for a
//! file of this machine and `openidea://open?ssh=<host>&project=<folder>` for a project folder on an
//! SSH host, and `ssh://<host>/<folder>` for a terminal.
//!
//! Anyone can write a link, so it only names things: the app looks the host up among the user's
//! SSH configurations and never connects to one that has none, and asks before it opens a file
//! outside the open projects.

use percent_encoding::percent_decode_str;
use std::path::{Component, Path, PathBuf};
use url::Url;

/// The scheme installed builds register with the system.
pub const SCHEME: &str = "openidea";

/// What a link asks to open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Link {
    Folder(RemoteFolder),
    File(LocalFile),
}

/// The local file a link names. It has not been looked at: the file may not exist.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalFile {
    /// Absolute, on a local drive, without `..`.
    pub path: PathBuf,
    /// 1-based.
    pub line: Option<u32>,
    /// 1-based.
    pub column: Option<u32>,
}

/// The project folder a link names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteFolder {
    /// An SSH configuration's id or name, or its address: `[user@]host[:port]`.
    pub host: String,
    /// Absolute.
    pub path: String,
}

/// Whether `arg` is a link the system hands to the app.
pub fn is_registered(arg: &str) -> bool {
    arg.split_once(':').is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case(SCHEME))
}

/// What `arg` names; `None` when `arg` is not a link.
pub fn parse(arg: &str) -> Option<Result<Link, String>> {
    if is_registered(arg) {
        return Some(open_link(arg));
    }
    let (scheme, _) = arg.split_once("://")?;
    scheme.eq_ignore_ascii_case("ssh").then(|| ssh_url(arg).map(Link::Folder))
}

/// The link in `args` (without the program name). The system starts the app with a clicked link as
/// its only argument; more of them could come from a quote inside the link, so they are refused.
pub fn in_args(args: &[String]) -> Result<Option<Link>, String> {
    match args.iter().take_while(|arg| *arg != "--").find_map(|arg| parse(arg)) {
        Some(_) if args.len() > 1 => Err("A link must be the only argument".into()),
        link => link.transpose(),
    }
}

fn open_link(link: &str) -> Result<Link, String> {
    let unsupported = || {
        format!(
            "Unsupported link. Expected {SCHEME}://open?file=/<file> or {SCHEME}://open?ssh=<host>&project=/<folder>"
        )
    };
    let url = Url::parse(link).map_err(|_| unsupported())?;
    // A fragment is the rest of a folder's name whose `#` was not percent-encoded.
    if url.authority() != "open" || !matches!(url.path(), "" | "/") || url.fragment().is_some() {
        return Err(unsupported());
    }
    let (mut host, mut path, mut file, mut line, mut column) = (None, None, None, None, None);
    for (key, value) in url.query_pairs() {
        let field = match &*key {
            "ssh" => &mut host,
            "project" => &mut path,
            "file" => &mut file,
            "line" => &mut line,
            "column" => &mut column,
            _ => continue,
        };
        if field.replace(value.into_owned()).is_some() {
            return Err(unsupported());
        }
    }
    match (file, host, path) {
        (Some(file), None, None) => local_file(file, line, column).map(Link::File),
        (None, Some(host), Some(path)) => folder(host, path).map(Link::Folder),
        _ => Err(unsupported()),
    }
}

fn local_file(file: String, line: Option<String>, column: Option<String>) -> Result<LocalFile, String> {
    let path = PathBuf::from(&file);
    // A network path would send the user's credentials to its server as soon as it is looked at.
    // One with `..` isn't where its beginning says.
    if !path.is_absolute()
        || file.starts_with(['/', '\\']) && file[1..].starts_with(['/', '\\'])
        || path.components().any(|c| c == Component::ParentDir)
        || !readable(&file)
    {
        return Err("The link's file must be an absolute path on this machine".into());
    }
    // Tools send 0 or -1 for a position they don't know.
    let position = |value: Option<String>| value?.parse().ok().filter(|n| *n > 0);
    let line = position(line);
    Ok(LocalFile { path, line, column: line.and(position(column)) })
}

/// Whether `s` shows as what it is: no control characters, none that reorder the text around them,
/// and no replacement characters, which percent-encoded bytes that aren't UTF-8 decode to.
fn readable(s: &str) -> bool {
    let reorders = |c| matches!(c, '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}');
    !s.contains(|c: char| c.is_control() || c == char::REPLACEMENT_CHARACTER || reorders(c))
}

impl LocalFile {
    /// Whether the file is in `folder`, going by the names alone.
    pub fn is_in(&self, folder: &Path) -> bool {
        self.path.starts_with(folder)
    }

    /// The app's arguments that open the file.
    pub fn args(&self) -> Vec<String> {
        let mut args = vec!["--file".to_owned(), self.path.to_string_lossy().into_owned()];
        for (flag, n) in [("--line", self.line), ("--column", self.column)] {
            args.extend(n.into_iter().flat_map(|n| [flag.to_owned(), n.to_string()]));
        }
        args
    }
}

fn ssh_url(link: &str) -> Result<RemoteFolder, String> {
    let unsupported = || "Unsupported link. Expected ssh://<host>/<folder>".to_owned();
    let url = Url::parse(link).map_err(|_| unsupported())?;
    if url.query().is_some() || url.fragment().is_some() {
        return Err(unsupported());
    }
    let decode = |part: &str| percent_decode_str(part).decode_utf8_lossy().into_owned();
    folder(decode(url.authority()), decode(url.path()))
}

fn folder(host: String, path: String) -> Result<RemoteFolder, String> {
    if host.trim().is_empty() || !readable(&host) {
        return Err("The link names no SSH host".into());
    }
    // `//host/share` and `\` would make it a network path on Windows.
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') || !readable(&path) {
        return Err("The link's project must be an absolute folder on the SSH host".into());
    }
    Ok(RemoteFolder { host, path })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(host: &str, path: &str) -> Link {
        Link::Folder(RemoteFolder { host: host.into(), path: path.into() })
    }

    /// `/srv/app`, with a drive on Windows: a rooted path without one is not absolute there.
    const ROOT: &str = if cfg!(windows) { "C:/srv/app" } else { "/srv/app" };

    #[test]
    fn an_open_link_names_a_local_file_and_a_position() {
        for (query, path, line, column) in [
            ("/Index%20Controller.php&line=215&column=3", "/Index Controller.php", Some(215), Some(3)),
            ("/a.php", "/a.php", None, None),
            ("/a.php&line=7", "/a.php", Some(7), None),
            // A column needs its line, and tools send 0 or -1 for an unknown one.
            ("/a.php&column=3", "/a.php", None, None),
            ("/a.php&line=0&column=3", "/a.php", None, None),
            ("/a.php&line=-1", "/a.php", None, None),
        ] {
            let link = format!("openidea://open?file={ROOT}{query}");
            let file = LocalFile { path: format!("{ROOT}{path}").into(), line, column };
            assert_eq!(parse(&link), Some(Ok(Link::File(file))), "{link}");
        }
    }

    #[test]
    fn a_file_link_becomes_the_options_that_open_it() {
        let args = |line, column| LocalFile { path: "/srv/a.php".into(), line, column }.args();
        assert_eq!(args(None, None), ["--file", "/srv/a.php"]);
        assert_eq!(args(Some(2), Some(3)), ["--file", "/srv/a.php", "--line", "2", "--column", "3"]);
    }

    #[test]
    fn a_file_is_in_a_folder_by_its_whole_names() {
        let file = LocalFile { path: "/srv/app/a.php".into(), line: None, column: None };
        assert!(file.is_in(Path::new("/srv/app")));
        assert!(!file.is_in(Path::new("/srv/ap")));
        assert!(!file.is_in(Path::new("/srv/app/b")));
    }

    #[test]
    fn files_elsewhere_and_unreadable_names_are_refused() {
        for file in [
            "",
            "a.php",
            "~/a.php",
            "//server/share/a.php",
            "%5C%5Cserver%5Cshare%5Ca.php",
            "%5C%5C%3F%5CUNC%5Cserver%5Cshare%5Ca.php",
            "/%5Cserver/share/a.php",
            &format!("{ROOT}/../secret"),
            &format!("{ROOT}/a%00.php"),
            &format!("{ROOT}/a%0A.php"),
            &format!("{ROOT}/%E2%80%AEphp.a"),
            &format!("{ROOT}/%FF.php"),
            &format!("{ROOT}/a.php&file={ROOT}/b.php"),
            &format!("{ROOT}/a.php&ssh=devbox"),
            &format!("{ROOT}/a.php&ssh=devbox&project=/w/app"),
            &format!("{ROOT}/c#a.php"),
        ] {
            let link = format!("openidea://open?file={file}");
            assert!(matches!(parse(&link), Some(Err(_))), "{link}: {:?}", parse(&link));
        }
    }

    #[test]
    fn an_open_link_names_a_folder_on_an_ssh_host() {
        for (link, host, path) in [
            ("openidea://open?ssh=devbox&project=/home/me/app", "devbox", "/home/me/app"),
            ("OpenIDEA://open/?project=%2Fhome%2Fme%2Fapp&ssh=me%40devbox%3A2222", "me@devbox:2222", "/home/me/app"),
            // Both ways browsers encode a query: `encodeURIComponent` and `URLSearchParams`.
            ("openidea://open?ssh=My%20Server&project=/w/my%20app%2B%26%23%25", "My Server", "/w/my app+&#%"),
            ("openidea://open?ssh=My+Server&project=/w/my+app", "My Server", "/w/my app"),
            ("openidea://open?ssh=%E5%BC%80%E5%8F%91%E6%9C%BA&project=/w/项目", "开发机", "/w/项目"),
            // What a later version may add doesn't break the link in this one.
            ("openidea://open?ssh=devbox&project=/w/app&line=3", "devbox", "/w/app"),
        ] {
            assert_eq!(parse(link), Some(Ok(at(host, path))), "{link}");
        }
    }

    #[test]
    fn an_ssh_url_names_a_folder_on_its_host() {
        for (link, host, path) in [
            ("ssh://devbox/home/me/app", "devbox", "/home/me/app"),
            ("ssh://me@10.0.0.5:2222/srv/my%20app", "me@10.0.0.5:2222", "/srv/my app"),
            ("ssh://My%20Server/srv/my app+x", "My Server", "/srv/my app+x"),
        ] {
            assert_eq!(parse(link), Some(Ok(at(host, path))), "{link}");
        }
    }

    #[test]
    fn paths_and_other_urls_are_not_links() {
        for arg in ["", "src", "/abs/a.rs:12:5", r"C:\work\app", "ssh:notes", "https://openidea.sh/open", "--file"] {
            assert_eq!(parse(arg), None, "{arg}");
        }
    }

    #[test]
    fn malformed_links_are_refused() {
        for link in [
            // Another action, or a local folder.
            "openidea://open",
            "openidea:open?ssh=devbox&project=/w/app",
            "openidea:///home/me/app",
            "openidea://run?ssh=devbox&project=/w/app",
            "openidea://open/run?ssh=devbox&project=/w/app",
            "openidea://me@open:80?ssh=devbox&project=/w/app",
            // No host, no folder, or two of them.
            "openidea://open?project=/w/app",
            "openidea://open?ssh=&project=/w/app",
            "openidea://open?ssh=%20&project=/w/app",
            "openidea://open?ssh=devbox",
            "openidea://open?ssh=devbox&ssh=other&project=/w/app",
            "openidea://open?ssh=devbox&project=/w/app&project=/w/other",
            "ssh:///w/app",
            "ssh://devbox",
            // Not an absolute folder.
            "openidea://open?ssh=devbox&project=",
            "openidea://open?ssh=devbox&project=w/app",
            "openidea://open?ssh=devbox&project=~/app",
            "openidea://open?ssh=devbox&project=../app",
            "openidea://open?ssh=devbox&project=//server/share",
            "openidea://open?ssh=devbox&project=%5C%5Cserver%5Cshare",
            // Control characters, bytes that aren't UTF-8, and names cut short by a bare `#` or `?`.
            "openidea://open?ssh=devbox&project=/w/app%00/x",
            "openidea://open?ssh=devbox&project=/w/app%0Aid",
            "openidea://open?ssh=dev%00box&project=/w/app",
            "openidea://open?ssh=devbox&project=/w/%FF",
            "openidea://open?ssh=devbox&project=/w/c#app",
            "ssh://devbox/w/app%00",
            "ssh://devbox/w/c#app",
            "ssh://devbox/w/app?x",
            "ssh://dev box/w/app",
        ] {
            assert!(matches!(parse(link), Some(Err(_))), "{link}: {:?}", parse(link));
        }
    }

    #[test]
    fn a_link_is_the_only_argument() {
        let in_args = |args: &[&str]| in_args(&args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>());
        let link = "openidea://open?ssh=devbox&project=/w/app";
        assert_eq!(in_args(&[link]), Ok(Some(at("devbox", "/w/app"))));
        assert_eq!(in_args(&[]), Ok(None));
        assert_eq!(in_args(&["src", "--line", "3"]), Ok(None));
        assert!(in_args(&[&format!("openidea://open?file={ROOT}/a.php"), "--line", "3"]).is_err());
        assert!(in_args(&[link, "--file", "/etc/hosts"]).is_err());
        assert!(in_args(&["--new-window", "ssh://devbox/w/app"]).is_err());
        assert_eq!(in_args(&["--", link]), Ok(None));
    }
}
