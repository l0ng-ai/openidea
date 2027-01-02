//! Version managers that keep one install per tool version (mise, asdf): where their
//! installs and shims live. SDK detection lists the installs; child processes get the
//! shims on `PATH` when the manager's shell hook didn't run (an app started from the Dock,
//! `mise activate` only in an interactive rc file).

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

pub const MISE: &str = "mise";
pub const ASDF: &str = "asdf";

/// A toolchain the version managers install.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    Java,
    Node,
    Python,
    Go,
    Maven,
    Gradle,
    Ruby,
    Zig,
    Gleam,
    Erlang,
    Rebar3,
}

impl Tool {
    /// The tool's names in mise and asdf plugins (`nodejs`, `golang`, `rebar` are asdf's).
    /// mise keeps installs pinned as `"aqua:gleam-lang/gleam"` under `aqua-gleam-lang-gleam`,
    /// and `"github:erlang/rebar3"` under `github-erlang-rebar3`.
    pub fn names(self) -> &'static [&'static str] {
        match self {
            Tool::Java => &["java"],
            Tool::Node => &["node", "nodejs"],
            Tool::Python => &["python"],
            Tool::Go => &["go", "golang"],
            Tool::Maven => &["maven"],
            Tool::Gradle => &["gradle"],
            Tool::Ruby => &["ruby"],
            Tool::Zig => &["zig"],
            Tool::Gleam => &["gleam", "aqua-gleam-lang-gleam"],
            Tool::Erlang => &["erlang"],
            Tool::Rebar3 => &["rebar", "rebar3", "github-erlang-rebar3"],
        }
    }
}

/// One version manager's data directory (`installs/`, `shims/`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Manager {
    pub name: &'static str,
    pub dir: PathBuf,
}

impl Manager {
    pub fn shims(&self) -> PathBuf {
        self.dir.join("shims")
    }

    /// `installs/<tool>/<version>` directories of `tool`, sorted. The alias links mise
    /// adds next to an install (`21 -> ./21.0.2`, `latest`) are left out; a link to an
    /// install elsewhere (`mise link`) is kept.
    pub fn installs(&self, tool: Tool) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for name in tool.names() {
            let Ok(entries) = std::fs::read_dir(self.dir.join("installs").join(name)) else { continue };
            for e in entries.flatten() {
                let path = e.path();
                let alias = e.file_type().is_ok_and(|t| t.is_symlink())
                    && std::fs::read_link(&path).is_ok_and(|t| t.is_relative() && t.components().count() <= 2);
                if !alias && path.is_dir() {
                    out.push(path);
                }
            }
        }
        out.sort();
        out
    }

    /// The install of `tool` named `version` exactly (alias links included).
    pub fn install_named(&self, tool: Tool, version: &str) -> Option<PathBuf> {
        if version.is_empty() || version.contains(['/', '\\']) || version.starts_with('.') {
            return None;
        }
        tool.names().iter().map(|n| self.dir.join("installs").join(n).join(version)).find(|p| p.is_dir())
    }
}

/// mise's and asdf's data directories that exist, as this process's environment (and the
/// login shell's) set them.
pub fn managers() -> Vec<Manager> {
    let lookup = |k: &str| {
        crate::process::host_var_os(k)
            .or_else(|| crate::process::login_env()?.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()))
    };
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    managers_with(&lookup, home.as_deref()).into_iter().filter(|m| m.dir.is_dir()).collect()
}

/// mise: `MISE_DATA_DIR`, else `$XDG_DATA_HOME/mise`, else `~/.local/share/mise`
/// (`%LOCALAPPDATA%\mise` on Windows). asdf: `ASDF_DATA_DIR`, else `~/.asdf`.
pub fn managers_with(env: &dyn Fn(&str) -> Option<OsString>, home: Option<&Path>) -> Vec<Manager> {
    let var = |k: &str| env(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    let mise = var("MISE_DATA_DIR")
        .or_else(|| var("XDG_DATA_HOME").map(|d| d.join("mise")))
        .or_else(|| if cfg!(windows) { var("LOCALAPPDATA").map(|d| d.join("mise")) } else { None })
        .or_else(|| home.map(|h| h.join(".local/share/mise")));
    let asdf = var("ASDF_DATA_DIR").or_else(|| home.map(|h| h.join(".asdf")));
    let mut out = Vec::new();
    out.extend(mise.map(|dir| Manager { name: MISE, dir }));
    out.extend(asdf.map(|dir| Manager { name: ASDF, dir }));
    out
}

/// Every install of `tool` with the manager it came from, mise's first.
pub fn installs(tool: Tool) -> Vec<(PathBuf, &'static str)> {
    managers().iter().flat_map(|m| m.installs(tool).into_iter().map(|p| (p, m.name))).collect()
}

/// The manager whose installs `path` lies in.
pub fn manager_of(path: &Path) -> Option<&'static str> {
    manager_in(&managers(), path)
}

pub fn manager_in(managers: &[Manager], path: &Path) -> Option<&'static str> {
    managers.iter().find_map(|m| {
        let installs = m.dir.join("installs");
        let real = crate::canonicalize(&installs).ok();
        (path.starts_with(&installs) || real.is_some_and(|r| path.starts_with(r))).then_some(m.name)
    })
}

/// Whether `path` is a version manager's shim (it picks the version by the working directory).
pub fn is_shim(path: &Path) -> bool {
    path.parent().is_some_and(is_shims_dir)
}

/// Whether `dir` is a version manager's `shims` folder.
pub fn is_shims_dir(dir: &Path) -> bool {
    managers().iter().any(|m| m.shims() == dir)
}

/// Selects the Java of mise's shims, ahead of every mise config file.
pub const MISE_JAVA_VERSION: &str = "MISE_JAVA_VERSION";

/// The [`MISE_JAVA_VERSION`] that keeps `java_home`, given to Maven or Gradle started in `dir`:
/// a mise shim replaces `JAVA_HOME` with the one of the Java mise selects. Leaving Java out with
/// `MISE_DISABLE_TOOLS` would break a build that runs `java` through its shim. `var` looks up the
/// child's environment. `None` for another `program`, without mise or a JDK there, or when the
/// variable is set already.
pub fn shim_java_version(
    program: &str,
    java_home: &OsStr,
    dir: &Path,
    var: &dyn Fn(&str) -> Option<OsString>,
) -> Option<String> {
    if !crate::output_encoding::is_maven_or_gradle(program) || var(MISE_JAVA_VERSION).is_some() {
        return None;
    }
    let jdk = dir.join(java_home);
    if !jdk.join("bin").join(if cfg!(windows) { "java.exe" } else { "java" }).is_file() {
        return None;
    }
    let home = var("HOME").or_else(|| var("USERPROFILE")).map(PathBuf::from);
    if !managers_with(var, home.as_deref()).iter().any(|m| m.name == MISE && dir.join(&m.dir).is_dir()) {
        return None;
    }
    let path = plain_path(&jdk)?.to_str()?.to_owned();
    // Several mise releases refuse a backslash here.
    Some(format!("path:{}", if cfg!(windows) { path.replace('\\', "/") } else { path }))
}

/// `dir` by a path mise takes in a `MISE_*_VERSION`, which it splits at white space and where it
/// refuses quotes and the like: a link to it, or its 8.3 form on Windows.
fn plain_path(dir: &Path) -> Option<PathBuf> {
    let allowed = if cfg!(windows) { r"/\:._+-~@" } else { "/:._+-~@" };
    let plain = |path: &Path| path.to_string_lossy().chars().all(|c| c.is_alphanumeric() || allowed.contains(c));
    if plain(dir) {
        return Some(dir.to_owned());
    }
    #[cfg(windows)]
    let short = crate::process::short_path(dir)?;
    #[cfg(unix)]
    let short = {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut hash = DefaultHasher::new();
        dir.hash(&mut hash);
        let link = crate::private_temp::dir("jdks").ok()?.join(format!("{:016x}", hash.finish()));
        // Another launch can have made it.
        let _ = std::os::unix::fs::symlink(dir, &link);
        std::fs::read_link(&link).is_ok_and(|target| target == dir).then_some(link)?
    };
    plain(&short).then_some(short)
}

/// Whether `dirs` reach the manager's own executable. A shim is a stub that re-execs it (`mise`
/// prints "failed to execute mise: program not found" without it), so a `PATH` that doesn't is
/// worse with the shims on it than without: every tool call in the child fails.
fn reaches_manager(dirs: &[PathBuf], name: &str, shims: &Path) -> bool {
    let pathext = std::env::var_os("PATHEXT");
    let names = crate::process::executable_names(name, cfg!(windows), pathext.as_deref().and_then(OsStr::to_str));
    dirs.iter().any(|dir| !dir.as_os_str().is_empty() && names.iter().any(|n| dir.join(n).is_file()))
        || shims_link_to_manager(shims, name)
}

/// mise's shims on Unix are symlinks to the `mise` binary itself, so they run without it on `PATH`.
fn shims_link_to_manager(shims: &Path, name: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(shims) else { return false };
    entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_symlink()))
        .take(8)
        .any(|e| std::fs::canonicalize(e.path()).is_ok_and(|t| t.is_file() && t.file_stem() == Some(OsStr::new(name))))
}

/// `path` (a `PATH` value) with the shims of a manager it doesn't reach yet: mise's in
/// front (a mise shim runs the next tool on `PATH` when no version is set), asdf's at the
/// end (an asdf shim fails then). A `PATH` that has a manager's shims or installs already
/// (its shell hook ran) is left as it is for that manager. One that has the shims but not the
/// manager itself loses them: a shell that uninstalled `mise` leaves a `PATH` that would
/// otherwise break every `node`/`npm` it starts.
pub fn path_with_shims(managers: &[Manager], path: &OsStr) -> OsString {
    let mut dirs: Vec<PathBuf> = if path.is_empty() { Vec::new() } else { std::env::split_paths(path).collect() };
    let mut changed = false;
    for m in managers {
        let shims = m.shims();
        let installs = m.dir.join("installs");
        if !reaches_manager(&dirs, m.name, &shims) {
            let before = dirs.len();
            dirs.retain(|d| d != &shims);
            if dirs.len() != before {
                tracing::warn!(target: "ide_core::version_managers", shims = %shims.display(), manager = m.name, "dropped shims: the manager is not on PATH");
                changed = true;
            }
            continue;
        }
        if !shims.is_dir() || dirs.iter().any(|d| d == &shims || d.starts_with(&installs)) {
            continue;
        }
        if m.name == MISE {
            dirs.insert(0, shims);
        } else {
            dirs.push(shims);
        }
        changed = true;
    }
    if !changed {
        return path.to_owned();
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn mkdir(p: &Path) {
        std::fs::create_dir_all(p).unwrap();
    }

    #[test]
    fn data_dirs_follow_the_environment() {
        let home = Path::new("/home/me");
        let none = |_: &str| None;
        let dirs: Vec<_> = managers_with(&none, Some(home)).into_iter().map(|m| (m.name, m.dir)).collect();
        if !cfg!(windows) {
            assert_eq!(dirs[0], (MISE, home.join(".local/share/mise")));
        }
        assert_eq!(dirs[1], (ASDF, home.join(".asdf")));

        let xdg = |k: &str| (k == "XDG_DATA_HOME").then(|| OsString::from("/xdg"));
        assert_eq!(managers_with(&xdg, Some(home))[0].dir, Path::new("/xdg/mise"));

        let custom = |k: &str| match k {
            "MISE_DATA_DIR" => Some(OsString::from("/opt/mise")),
            "XDG_DATA_HOME" => Some(OsString::from("/xdg")),
            "ASDF_DATA_DIR" => Some(OsString::from("/opt/asdf")),
            _ => None,
        };
        let dirs: Vec<_> = managers_with(&custom, Some(home)).into_iter().map(|m| m.dir).collect();
        assert_eq!(dirs, [PathBuf::from("/opt/mise"), PathBuf::from("/opt/asdf")]);
    }

    #[cfg(unix)]
    #[test]
    fn installs_skip_alias_links() {
        let tmp = tempfile::tempdir().unwrap();
        let mise = Manager { name: MISE, dir: tmp.path().join("mise") };
        let node = mise.dir.join("installs/node");
        mkdir(&node.join("20.11.0"));
        mkdir(&node.join("22.1.0"));
        std::os::unix::fs::symlink("./22.1.0", node.join("22")).unwrap();
        std::os::unix::fs::symlink("./22.1.0", node.join("latest")).unwrap();
        let elsewhere = tmp.path().join("opt-node");
        mkdir(&elsewhere);
        std::os::unix::fs::symlink(&elsewhere, node.join("linked")).unwrap();
        std::fs::write(node.join(".mise.backend.toml"), "").unwrap();

        let names: Vec<_> =
            mise.installs(Tool::Node).iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["20.11.0", "22.1.0", "linked"]);
        assert_eq!(mise.install_named(Tool::Node, "22"), Some(node.join("22")));
        assert_eq!(mise.install_named(Tool::Node, "18"), None);
        assert_eq!(mise.install_named(Tool::Node, "../node"), None);

        // asdf's plugin names.
        let asdf = Manager { name: ASDF, dir: tmp.path().join("asdf") };
        mkdir(&asdf.dir.join("installs/golang/1.22.1"));
        assert_eq!(asdf.installs(Tool::Go), [asdf.dir.join("installs/golang/1.22.1")]);
        assert_eq!(manager_in(&[mise.clone(), asdf.clone()], &node.join("20.11.0/bin/node")), Some(MISE));
        assert_eq!(manager_in(&[mise, asdf], tmp.path()), None);
    }

    /// A manager's own executable (`mise.exe` on Windows).
    fn program(dir: &Path, name: &str) {
        let file = if cfg!(windows) { dir.join(format!("{name}.exe")) } else { dir.join(name) };
        std::fs::write(file, "").unwrap();
    }

    #[test]
    fn shims_join_only_a_path_that_reaches_the_manager() {
        let tmp = tempfile::tempdir().unwrap();
        let mise = Manager { name: MISE, dir: tmp.path().join("mise") };
        let asdf = Manager { name: ASDF, dir: tmp.path().join("asdf") };
        let managers = [mise.clone(), asdf.clone()];
        let (empty, bin) = (tmp.path().join("empty"), tmp.path().join("bin"));
        for dir in [&empty, &bin, &mise.shims(), &asdf.shims()] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let only_empty = std::env::join_paths([&empty]).unwrap();
        assert_eq!(path_with_shims(&managers, &only_empty), only_empty, "neither manager is on PATH");

        // A shim re-execs its manager: with it on PATH, mise's shims lead and asdf's trail.
        program(&bin, MISE);
        program(&bin, ASDF);
        let on_bin = std::env::join_paths([&bin]).unwrap();
        let got = path_with_shims(&managers, &on_bin);
        assert_eq!(got, std::env::join_paths([&mise.shims(), &bin, &asdf.shims()]).unwrap());
        assert_eq!(path_with_shims(&managers, &got), got, "applied once");

        // `mise activate` put an install on PATH: mise is active, only asdf's shims join.
        let install = mise.dir.join("installs/node/22.1.0/bin");
        std::fs::create_dir_all(&install).unwrap();
        let active = std::env::join_paths([&install, &bin]).unwrap();
        assert_eq!(path_with_shims(&managers, &active), std::env::join_paths([&install, &bin, &asdf.shims()]).unwrap());

        // A PATH kept from a shell that had mise, with the binary since removed: the shims go,
        // so a child's `node`/`npm` fall back instead of failing on every call.
        let stale = std::env::join_paths([&mise.shims(), &empty]).unwrap();
        assert_eq!(path_with_shims(std::slice::from_ref(&mise), &stale), std::env::join_paths([&empty]).unwrap());

        // Shims that are symlinks to the manager (mise on Unix) run without it on PATH.
        #[cfg(unix)]
        {
            let home = tmp.path().join("home-bin");
            std::fs::create_dir_all(&home).unwrap();
            program(&home, MISE);
            std::os::unix::fs::symlink(home.join(MISE), mise.shims().join("node")).unwrap();
            assert_eq!(path_with_shims(std::slice::from_ref(&mise), &stale), stale, "linked shims stay");
            assert_eq!(
                path_with_shims(std::slice::from_ref(&mise), &only_empty),
                std::env::join_paths([&mise.shims(), &empty]).unwrap()
            );
        }
    }
}
