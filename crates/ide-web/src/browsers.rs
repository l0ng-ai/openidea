use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// An installed browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Browser {
    /// `chrome`, `firefox`, `safari`, `edge`, `brave`, `chromium`.
    pub id: String,
    pub name: String,
    /// The program that starts it, for a debugger that launches the browser itself.
    pub executable: Option<String>,
}

/// Where to open a web URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum BrowserTarget {
    /// The operating system's default browser.
    System,
    /// A browser detected by [`installed`], identified by its `id`.
    Known { id: String },
    /// A user-chosen browser executable (or macOS `.app` bundle).
    Custom { path: String },
}

/// Result of opening a URL in a configured browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct OpenBrowserResult {
    /// True when the configured browser could not be used and the system default browser was opened instead.
    pub fell_back: bool,
    /// Why the configured browser could not be used, when `fell_back` is true.
    pub fallback_reason: Option<String>,
}

struct Known {
    id: &'static str,
    name: &'static str,
    /// macOS application bundle names.
    mac: &'static [&'static str],
    /// Windows executables relative to Program Files / Local AppData.
    windows: &'static [&'static str],
    /// Windows executables relative to a Scoop root's `apps` folder.
    scoop: &'static [&'static str],
    /// Linux commands on `PATH`.
    linux: &'static [&'static str],
}

const KNOWN: &[Known] = &[
    Known {
        id: "chrome",
        name: "Chrome",
        mac: &["Google Chrome"],
        windows: &[r"Google\Chrome\Application\chrome.exe"],
        scoop: &[r"googlechrome\current\chrome.exe"],
        linux: &["google-chrome", "google-chrome-stable"],
    },
    Known {
        id: "firefox",
        name: "Firefox",
        mac: &["Firefox", "Firefox Developer Edition"],
        windows: &[r"Mozilla Firefox\firefox.exe"],
        scoop: &[r"firefox\current\firefox.exe"],
        linux: &["firefox"],
    },
    Known { id: "safari", name: "Safari", mac: &["Safari"], windows: &[], scoop: &[], linux: &[] },
    Known {
        id: "edge",
        name: "Edge",
        mac: &["Microsoft Edge"],
        windows: &[r"Microsoft\Edge\Application\msedge.exe"],
        scoop: &[],
        linux: &["microsoft-edge", "microsoft-edge-stable"],
    },
    Known {
        id: "brave",
        name: "Brave",
        mac: &["Brave Browser"],
        windows: &[r"BraveSoftware\Brave-Browser\Application\brave.exe"],
        scoop: &[r"brave\current\brave.exe"],
        linux: &["brave-browser", "brave"],
    },
    Known {
        id: "chromium",
        name: "Chromium",
        mac: &["Chromium"],
        windows: &[r"Chromium\Application\chrome.exe"],
        scoop: &[r"chromium\current\chrome.exe", r"ungoogled-chromium\current\chrome.exe"],
        linux: &["chromium", "chromium-browser"],
    },
];

/// Where browser `k` is installed, if it is.
fn locate(k: &Known) -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        let mut dirs = vec![PathBuf::from("/Applications")];
        if let Some(home) = std::env::var_os("HOME") {
            dirs.push(PathBuf::from(home).join("Applications"));
        }
        // Safari moved into the cryptex; /Applications keeps a link to it.
        dirs.push(PathBuf::from("/System/Volumes/Preboot/Cryptexes/App/System/Applications"));
        k.mac.iter().flat_map(|app| dirs.iter().map(move |d| d.join(format!("{app}.app")))).find(|p| p.exists())
    } else if cfg!(windows) {
        windows_candidates(k, |name| std::env::var_os(name)).into_iter().find(|p| p.is_file())
    } else {
        let path = std::env::var_os("PATH")?;
        let dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
        k.linux.iter().flat_map(|cmd| dirs.iter().map(move |d| d.join(cmd))).find(|p| p.is_file())
    }
}

/// Where browser `k` may be on Windows, in order: the installer's folders, then Scoop's.
fn windows_candidates(k: &Known, var: impl Fn(&str) -> Option<OsString>) -> Vec<PathBuf> {
    let bases: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
        .iter()
        .filter_map(|v| var(v))
        .map(PathBuf::from)
        .collect();
    let mut out: Vec<PathBuf> = k.windows.iter().flat_map(|exe| bases.iter().map(move |b| b.join(exe))).collect();
    let apps: Vec<PathBuf> = scoop_roots(&var).into_iter().map(|root| root.join("apps")).collect();
    out.extend(k.scoop.iter().flat_map(|exe| apps.iter().map(move |a| a.join(exe))));
    out
}

/// Scoop's roots: `SCOOP` (or `~\scoop`), `SCOOP_GLOBAL` (or `%ProgramData%\scoop`), and the
/// root of a `…\shims` folder on `PATH`, for an install moved elsewhere without the variable.
fn scoop_roots(var: &impl Fn(&str) -> Option<OsString>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut add = |p: PathBuf| {
        if !roots.contains(&p) {
            roots.push(p);
        }
    };
    match var("SCOOP") {
        Some(root) => add(PathBuf::from(root)),
        None => {
            if let Some(home) = var("USERPROFILE") {
                add(Path::new(&home).join("scoop"));
            }
        }
    }
    match var("SCOOP_GLOBAL") {
        Some(root) => add(PathBuf::from(root)),
        None => {
            if let Some(data) = var("ProgramData") {
                add(Path::new(&data).join("scoop"));
            }
        }
    }
    // Split by hand: the values are Windows paths wherever this runs (tests included).
    let path = var("PATH").map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    for dir in path.split(';') {
        if let Some((root, last)) = dir.trim_end_matches(['\\', '/']).rsplit_once(['\\', '/'])
            && last.eq_ignore_ascii_case("shims")
            && !root.is_empty()
        {
            add(PathBuf::from(root));
        }
    }
    roots
}

/// The program inside a located browser: the app bundle's executable on macOS.
fn executable(app: &Path) -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        let exe = app.join("Contents").join("MacOS").join(app.file_stem()?);
        exe.is_file().then_some(exe)
    } else {
        Some(app.to_path_buf())
    }
}

/// The known browsers installed on this machine, in a fixed order.
pub fn installed() -> Vec<Browser> {
    KNOWN
        .iter()
        .filter_map(|k| {
            let app = locate(k)?;
            Some(Browser {
                id: k.id.into(),
                name: k.name.into(),
                executable: executable(&app).map(|p| p.to_string_lossy().into_owned()),
            })
        })
        .collect()
}

fn validate_url(url: &str) -> IdeResult<()> {
    if !(url.starts_with("http://") || url.starts_with("https://") || url.starts_with("file://")) {
        return Err(IdeError::invalid(format!("not a web URL: {url}")));
    }
    Ok(())
}

fn direct_command(exe: &Path, url: &str) -> std::process::Command {
    let mut cmd = std::process::Command::new(exe);
    cmd.arg(url);
    cmd
}

#[cfg(target_os = "macos")]
fn is_macos_app_bundle(path: &Path) -> bool {
    path.is_dir() && path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
}

fn is_valid_custom_browser(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        path.is_file() || is_macos_app_bundle(path)
    }
    #[cfg(not(target_os = "macos"))]
    {
        path.is_file()
    }
}

fn launch_system(url: &str) -> std::io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        spawn_commands(open::commands(url))
    }
    #[cfg(not(target_os = "linux"))]
    {
        open::that_detached(url)
    }
}

fn launch_known(app: &Path, url: &str) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        open::with_detached(url, app.to_string_lossy().as_ref())
    }
    #[cfg(not(target_os = "macos"))]
    {
        spawn_commands(vec![direct_command(app, url)])
    }
}

fn launch_custom(path: &Path, url: &str) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    if is_macos_app_bundle(path) {
        return open::with_detached(url, path.to_string_lossy().as_ref());
    }
    spawn_commands(vec![direct_command(path, url)])
}

/// Opens `url` in browser `id`, or in the system default browser.
pub fn open(url: &str, id: Option<&str>) -> IdeResult<()> {
    validate_url(url)?;
    let app = match id {
        None => None,
        Some(id) => {
            let known =
                KNOWN.iter().find(|k| k.id == id).ok_or_else(|| IdeError::invalid(format!("unknown browser: {id}")))?;
            Some(locate(known).ok_or_else(|| IdeError::unavailable(format!("{} is not installed", known.name)))?)
        }
    };
    let result = match &app {
        None => launch_system(url),
        Some(app) => launch_known(app, url),
    };
    result.map_err(|e| IdeError::unavailable(format!("cannot open the browser: {e}")))
}

/// Opens `url` in `target`, falling back to the system default browser if the configured browser
/// is missing or fails to launch.
pub fn open_target(url: &str, target: &BrowserTarget) -> IdeResult<OpenBrowserResult> {
    open_target_with(url, target, locate, is_valid_custom_browser, launch_known, launch_custom, launch_system)
}

fn open_target_with(
    url: &str,
    target: &BrowserTarget,
    locate_known: impl Fn(&Known) -> Option<PathBuf>,
    valid_custom: impl Fn(&Path) -> bool,
    run_known: impl Fn(&Path, &str) -> std::io::Result<()>,
    run_custom: impl Fn(&Path, &str) -> std::io::Result<()>,
    run_system: impl Fn(&str) -> std::io::Result<()>,
) -> IdeResult<OpenBrowserResult> {
    validate_url(url)?;
    let fallback_reason = match target {
        BrowserTarget::System => {
            run_system(url).map_err(|e| IdeError::unavailable(format!("cannot open the browser: {e}")))?;
            return Ok(OpenBrowserResult { fell_back: false, fallback_reason: None });
        }
        BrowserTarget::Known { id } => match KNOWN.iter().find(|k| k.id == id) {
            None => format!("Browser '{id}' is not recognized"),
            Some(known) => match locate_known(known) {
                None => format!("{} is not installed", known.name),
                Some(app) => match run_known(&app, url) {
                    Ok(()) => return Ok(OpenBrowserResult { fell_back: false, fallback_reason: None }),
                    Err(e) => format!("Cannot launch {}: {e}", known.name),
                },
            },
        },
        BrowserTarget::Custom { path } => {
            let trimmed = path.trim();
            if trimmed.is_empty() {
                "Custom browser path is empty".to_owned()
            } else {
                let candidate = Path::new(trimmed);
                if !valid_custom(candidate) {
                    format!("Browser executable not found: {trimmed}")
                } else {
                    match run_custom(candidate, url) {
                        Ok(()) => return Ok(OpenBrowserResult { fell_back: false, fallback_reason: None }),
                        Err(e) => format!("Cannot launch {trimmed}: {e}"),
                    }
                }
            }
        }
    };
    run_system(url)
        .map_err(|e| IdeError::unavailable(format!("{fallback_reason}; cannot open default browser: {e}")))?;
    Ok(OpenBrowserResult { fell_back: true, fallback_reason: Some(fallback_reason) })
}

/// Starts the first command that runs, with the host's environment (cleaning Linux AppImage paths
/// and avoiding console flashes on Windows), and reaps it in the background.
fn spawn_commands(commands: Vec<std::process::Command>) -> std::io::Result<()> {
    use std::process::Stdio;
    let mut last_err = None;
    for mut cmd in commands {
        ide_core::process::prepare(&mut cmd).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        match cmd.spawn() {
            Ok(mut child) => {
                std::thread::spawn(move || child.wait());
                return Ok(());
            }
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("no launcher available")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn ids_are_unique() {
        let mut ids: Vec<_> = KNOWN.iter().map(|k| k.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), KNOWN.len());
    }

    #[test]
    fn windows_looks_in_scoop_roots_after_program_files() {
        let env = |name: &str| -> Option<OsString> {
            match name {
                "ProgramFiles" => Some(r"C:\Program Files".into()),
                "SCOOP" => Some(r"D:\scoop\me".into()),
                "ProgramData" => Some(r"C:\ProgramData".into()),
                "PATH" => Some(r"C:\Windows;E:\tools\scoop\shims\;D:\scoop\me\shims".into()),
                _ => None,
            }
        };
        let chromium = KNOWN.iter().find(|k| k.id == "chromium").unwrap();
        let found: Vec<String> =
            windows_candidates(chromium, env).iter().map(|p| p.to_string_lossy().replace('/', "\\")).collect();
        assert_eq!(found[0], r"C:\Program Files\Chromium\Application\chrome.exe");
        assert!(found.contains(&r"D:\scoop\me\apps\chromium\current\chrome.exe".to_owned()), "{found:?}");
        assert!(found.contains(&r"C:\ProgramData\scoop\apps\chromium\current\chrome.exe".to_owned()), "{found:?}");
        assert!(found.contains(&r"E:\tools\scoop\apps\chromium\current\chrome.exe".to_owned()), "{found:?}");
        // The shims folder of the root already listed adds nothing.
        assert_eq!(found.iter().filter(|p| p.starts_with(r"D:\scoop\me\apps\chromium")).count(), 1);
    }

    #[test]
    fn refuses_non_web_urls() {
        assert!(open("/etc/passwd", None).is_err());
        assert!(open("javascript:alert(1)", None).is_err());
        assert!(open("http://127.0.0.1/", Some("netscape")).is_err());
        assert!(open_target("javascript:alert(1)", &BrowserTarget::System).is_err());
    }

    #[test]
    fn opens_detected_and_custom_browsers_directly() {
        let calls = RefCell::new(Vec::<String>::new());
        let ok_known = |app: &Path, url: &str| {
            calls.borrow_mut().push(format!("known:{}:{url}", app.display()));
            Ok(())
        };
        let ok_custom = |app: &Path, url: &str| {
            calls.borrow_mut().push(format!("custom:{}:{url}", app.display()));
            Ok(())
        };
        let ok_system = |url: &str| {
            calls.borrow_mut().push(format!("system:{url}"));
            Ok(())
        };

        let r1 = open_target_with(
            "http://localhost:8080/",
            &BrowserTarget::Known { id: "chrome".into() },
            |k| (k.id == "chrome").then(|| PathBuf::from("/opt/chrome")),
            |_| false,
            ok_known,
            ok_custom,
            ok_system,
        )
        .unwrap();
        assert_eq!(r1, OpenBrowserResult { fell_back: false, fallback_reason: None });

        let r2 = open_target_with(
            "http://localhost:8080/app",
            &BrowserTarget::Custom { path: "  /usr/bin/my-browser  ".into() },
            |_| None,
            |p| p == Path::new("/usr/bin/my-browser"),
            ok_known,
            ok_custom,
            ok_system,
        )
        .unwrap();
        assert_eq!(r2, OpenBrowserResult { fell_back: false, fallback_reason: None });

        assert_eq!(
            calls.into_inner(),
            vec!["known:/opt/chrome:http://localhost:8080/", "custom:/usr/bin/my-browser:http://localhost:8080/app",]
        );
    }

    #[test]
    fn falls_back_to_system_browser_when_missing_or_unlaunchable() {
        let system_urls = RefCell::new(Vec::<String>::new());
        let ok_system = |url: &str| {
            system_urls.borrow_mut().push(url.to_owned());
            Ok(())
        };

        let missing_known = open_target_with(
            "http://localhost:8080/",
            &BrowserTarget::Known { id: "edge".into() },
            |_| None,
            |_| false,
            |_, _| Ok(()),
            |_, _| Ok(()),
            ok_system,
        )
        .unwrap();
        assert!(missing_known.fell_back);
        assert_eq!(missing_known.fallback_reason.as_deref(), Some("Edge is not installed"));

        let missing_custom = open_target_with(
            "http://localhost:3000/",
            &BrowserTarget::Custom { path: "/no/such/browser".into() },
            |_| None,
            |_| false,
            |_, _| Ok(()),
            |_, _| Ok(()),
            ok_system,
        )
        .unwrap();
        assert!(missing_custom.fell_back);
        assert!(missing_custom.fallback_reason.unwrap().contains("/no/such/browser"));

        let spawn_failed = open_target_with(
            "http://localhost:5173/",
            &BrowserTarget::Custom { path: "/usr/bin/broken".into() },
            |_| None,
            |_| true,
            |_, _| Ok(()),
            |_, _| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied")),
            ok_system,
        )
        .unwrap();
        assert!(spawn_failed.fell_back);
        assert!(spawn_failed.fallback_reason.unwrap().contains("denied"));

        assert_eq!(
            system_urls.into_inner(),
            vec!["http://localhost:8080/", "http://localhost:3000/", "http://localhost:5173/"]
        );
    }

    #[test]
    fn rejects_invalid_url_without_falling_back() {
        let called = RefCell::new(false);
        let err = open_target_with(
            "file:///etc/passwd",
            &BrowserTarget::Known { id: "edge".into() },
            |_| None,
            |_| false,
            |_, _| Ok(()),
            |_, _| Ok(()),
            |_| {
                *called.borrow_mut() = true;
                Ok(())
            },
        );
        // `file://` is allowed by validate_url; verify non-web scheme does not trigger fallback.
        assert!(err.is_ok());
        assert!(*called.borrow());

        *called.borrow_mut() = false;
        let bad = open_target_with(
            "mailto:user@example.com",
            &BrowserTarget::Known { id: "edge".into() },
            |_| None,
            |_| false,
            |_, _| Ok(()),
            |_, _| Ok(()),
            |_| {
                *called.borrow_mut() = true;
                Ok(())
            },
        );
        assert!(bad.is_err());
        assert!(!*called.borrow());
    }
}
