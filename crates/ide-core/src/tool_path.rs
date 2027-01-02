//! Where the IDE looks up the executables it runs: language servers, the tools
//! their settings come from, installers. An app started from the desktop gets a
//! minimal `PATH`, and version managers set theirs up in shell rc files.

use crate::process::{host_var_os, host_var_os_in, login_env};
use crate::version_managers;
use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

/// Why netcoredbg can't be installed here, for the two platforms Samsung publishes no build
/// for; the tool installer and the debugger's "not found" error both say it.
pub fn netcoredbg_no_prebuilt(intel_mac: bool, windows_arm64: bool) -> Option<String> {
    let platform = match (intel_mac, windows_arm64) {
        (true, _) => "Intel Macs",
        (_, true) => "Windows on ARM64",
        _ => return None,
    };
    Some(format!(
        "Samsung publishes no prebuilt netcoredbg for {platform}. Build it from source \
         (https://github.com/Samsung/netcoredbg#building-from-source-code), then put `netcoredbg` on PATH \
         or set its executable path in Settings › Languages & Frameworks › Language Servers"
    ))
}

/// Where executables are looked up: this process's `PATH` (the login shell's in the
/// app), the login shell's `PATH` as last read, then per-user directories and mise's,
/// asdf's and pyenv's shims, for when the shell's setup didn't reach the app. Language server
/// launchers, their settings hooks and tool detection all look here, so a settings
/// hook finds the executable its server is launched from.
pub fn search_path() -> OsString {
    search_path_for(None)
}

/// [`search_path`] for a child started in `dir`: the `PATH` of the project holding it
/// ([`crate::project_env`], e.g. a Nix devshell's) comes first.
pub fn search_path_in(dir: &Path) -> OsString {
    search_path_for(Some(dir))
}

fn search_path_for(dir: Option<&Path>) -> OsString {
    crate::process::cached_search_path(dir, || compute_search_path(dir))
}

fn compute_search_path(dir: Option<&Path>) -> OsString {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    let shell_path = login_env().and_then(|env| env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.clone()));
    let shims: Vec<PathBuf> = version_managers::managers().iter().map(|m| m.shims()).collect();
    // The Windows user `PATH` may not reach a process started before it was set; append its
    // entries after the inherited ones so missing user tools still resolve.
    let user_path = crate::process::user_path();
    let dirs = search_dirs_with(
        match dir {
            Some(dir) => host_var_os_in(dir, "PATH"),
            None => host_var_os("PATH"),
        }
        .as_deref(),
        shell_path.as_deref(),
        user_path.as_deref(),
        home.as_deref(),
        &shims,
        |d| d.is_dir(),
    );
    std::env::join_paths(dirs).unwrap_or_default()
}

/// Ruby code printing where `gem install` puts executables: the Ruby's own `Gem.bindir`, which
/// Homebrew's Ruby keeps off `PATH`, and the `--user-install` one.
pub const RUBY_GEM_BIN_SCRIPT: &str = "puts Gem.bindir, File.join(Gem.user_dir, 'bin')";

/// The directories [`RUBY_GEM_BIN_SCRIPT`] printed that exist.
pub fn gem_bin_dirs(output: &str) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    for dir in output.lines().map(str::trim).map(PathBuf::from) {
        if dir.is_absolute() && dir.is_dir() && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    dirs
}

/// Resolves a command on the shared path, or an explicit path relative to `root`.
pub fn find_command(command: &str, search: &OsStr, root: &Path) -> Option<PathBuf> {
    let path = Path::new(command);
    let explicit = path.parent().is_some_and(|p| !p.as_os_str().is_empty());
    let pathext = host_var_os("PATHEXT");
    let names = crate::process::executable_names(command, cfg!(windows), pathext.as_deref().and_then(OsStr::to_str));
    let dirs = if explicit {
        vec![root.to_path_buf()]
    } else {
        std::env::split_paths(search).filter(|p| !p.as_os_str().is_empty()).map(|p| root.join(p)).collect()
    };
    dirs.into_iter().find_map(|dir| names.iter().map(|name| dir.join(name)).find(|p| is_executable(p)))
}

/// For trusted project commands only: `global.json` may itself point at project code.
/// Let the CLI evaluate SDK version, roll-forward and prerelease rules in the actual cwd.
pub fn local_dotnet(dir: &Path, primary: Option<&Path>) -> Option<PathBuf> {
    use crate::cli_process::{CliTool, Decoding};

    let local = std::env::home_dir()?.join(".dotnet").join(if cfg!(windows) { "dotnet.exe" } else { "dotnet" });
    if !is_executable(&local) || primary == Some(&local) {
        return None;
    }
    let resolves = |exe: &Path| {
        let mut cmd = std::process::Command::new(exe);
        cmd.arg("--version").current_dir(dir).env("DOTNET_NOLOGO", "1").env("DOTNET_CLI_TELEMETRY_OPTOUT", "1");
        CliTool::new("dotnet", Decoding::Utf8Lossy)
            .max_output(65536)
            .run(cmd, std::time::Duration::from_secs(30), None)
            .is_ok_and(|out| out.success)
    };
    select_local_dotnet(dir, primary, local, resolves)
}

fn select_local_dotnet(
    dir: &Path,
    primary: Option<&Path>,
    local: PathBuf,
    resolves: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    if let Some(exe) = primary
        && (!dir.ancestors().any(|p| p.join("global.json").is_file()) || resolves(exe))
    {
        return None;
    }
    resolves(&local).then_some(local)
}

const GH_FALLBACK_PATHS: &[&str] = if cfg!(windows) {
    &[r"C:\Program Files\GitHub CLI\gh.exe"]
} else {
    &["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh", "/snap/bin/gh"]
};

/// Locates `gh` across `OPENIDEA_GH`, [`search_path`] (which includes IDE-managed tools
/// only when installed, then the user's `PATH`), and standard OS install locations.
pub fn find_gh_executable() -> Option<PathBuf> {
    let explicit = std::env::var_os("OPENIDEA_GH").map(PathBuf::from);
    find_gh_in(explicit.as_deref(), &search_path(), GH_FALLBACK_PATHS)
}

/// Locates a pre-installed `gh` outside [`search_path`] (`OPENIDEA_GH`, Windows Program Files,
/// Linux Snap) so tool detection reports it as available without prompting for a duplicate install.
pub fn find_gh_outside_search_path() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("OPENIDEA_GH").map(PathBuf::from).filter(|p| is_executable(p)) {
        return Some(explicit);
    }
    GH_FALLBACK_PATHS.iter().map(PathBuf::from).find(|p| is_executable(p))
}

pub fn find_gh_in(explicit: Option<&Path>, search: &OsStr, fallbacks: &[&str]) -> Option<PathBuf> {
    if let Some(explicit) = explicit.filter(|p| is_executable(p)) {
        return Some(explicit.to_path_buf());
    }
    if let Some(found) = find_command("gh", search, Path::new("")) {
        return Some(found);
    }
    fallbacks.iter().map(PathBuf::from).find(|p| is_executable(p))
}

fn is_executable(path: &Path) -> bool {
    crate::process::file_kind(path).1
}

/// [`search_path`]'s directories, in order and once each. Only absolute ones: a
/// relative entry (`.`, `node_modules/.bin`) resolves against the project, which
/// could then supply the tools the IDE runs. One that can't be joined (a `:` in a
/// directory name) is left out rather than failing the whole path.
#[cfg(test)]
fn search_dirs(
    process_path: Option<&OsStr>,
    shell_path: Option<&OsStr>,
    user_path: Option<&OsStr>,
    home: Option<&Path>,
    shims: &[PathBuf],
) -> Vec<PathBuf> {
    search_dirs_with(process_path, shell_path, user_path, home, shims, |_| true)
}

fn search_dirs_with(
    process_path: Option<&OsStr>,
    shell_path: Option<&OsStr>,
    user_path: Option<&OsStr>,
    home: Option<&Path>,
    shims: &[PathBuf],
    fallback_exists: impl Fn(&Path) -> bool,
) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> =
        process_path.into_iter().chain(shell_path).chain(user_path).flat_map(std::env::split_paths).collect();
    if let Some(home) = home {
        dirs.extend(USER_DIRS.iter().map(|d| home.join(d)).filter(|d| fallback_exists(d)));
        dirs.extend(nvm_bins(&home.join(".nvm/versions/node")));
    }
    dirs.extend(RUSTUP_PROXY_DIRS.iter().map(PathBuf::from).filter(|d| fallback_exists(d)));
    // Version managers' shims after real tool directories: a shim exists for a command any
    // installed version has, and fails when the selected one lacks it. Before the system's,
    // as the managers' shell setup puts them.
    dirs.extend(home.map(|h| h.join(".pyenv/shims")).filter(|d| fallback_exists(d)));
    dirs.extend(shims.iter().filter(|d| fallback_exists(d)).cloned());
    dirs.extend(SYSTEM_DIRS.iter().map(PathBuf::from));
    let mut seen = HashSet::new();
    dirs.retain(|d| d.is_absolute() && std::env::join_paths([d]).is_ok() && seen.insert(d.clone()));
    dirs
}

/// Tool directories below the home directory.
const USER_DIRS: &[&str] = &[
    ".cargo/bin",
    ".local/bin",
    "go/bin",
    // `dotnet tool install --global` puts fsautocomplete, csharp-ls and friends here.
    ".dotnet/tools",
    ".bun/bin",
    ".deno/bin",
    ".npm-global/bin",
    ".volta/bin",
    // Set up in shell rc files: fnm's default Node and pnpm's global bin (Linux, then macOS).
    ".local/share/fnm/aliases/default/bin",
    "Library/Application Support/fnm/aliases/default/bin",
    ".fnm/aliases/default/bin",
    ".local/share/pnpm/bin",
    ".local/share/pnpm",
    "Library/pnpm/bin",
    "Library/pnpm",
];

/// Homebrew's `rustup` keeps its toolchain proxies (`cargo`, `rust-analyzer`, …) in its own
/// prefix, off `PATH` unless the shell adds it: these play the part of `~/.cargo/bin`.
pub const RUSTUP_PROXY_DIRS: &[&str] =
    &["/opt/homebrew/opt/rustup/bin", "/usr/local/opt/rustup/bin", "/home/linuxbrew/.linuxbrew/opt/rustup/bin"];

const SYSTEM_DIRS: &[&str] = &["/opt/homebrew/bin", "/usr/local/go/bin", "/usr/local/bin", "/usr/bin", "/bin"];

/// Whether `dir` is one of the system's own bin directories, which [`search_path`] adds
/// whatever `PATH` holds.
pub fn is_system_dir(dir: &Path) -> bool {
    SYSTEM_DIRS.iter().any(|d| Path::new(d) == dir)
}

/// The `bin` directories of nvm's Node versions in `dir`, newest first.
fn nvm_bins(dir: &Path) -> Vec<PathBuf> {
    let mut versions: Vec<(Vec<u64>, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| (version_key(&e.file_name().to_string_lossy()), e.path().join("bin")))
        .collect();
    versions.sort();
    versions.into_iter().rev().map(|(_, bin)| bin).collect()
}

/// `v22.10.1` as `[22, 10, 1]`: v22 is newer than v9, v20.10 newer than v20.9.
pub fn version_key(name: &str) -> Vec<u64> {
    name.trim_start_matches('v').split('.').map(|n| n.parse().unwrap_or(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_dotnet_only_replaces_an_unusable_host() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("app");
        let local = root.path().join("local");
        let primary = root.path().join("system");
        std::fs::write(root.path().join("global.json"), r#"{"sdk":{"version":"8.0.427"}}"#).unwrap();
        let select =
            |host, compatible: &Path| super::select_local_dotnet(&dir, host, local.clone(), |exe| exe == compatible);
        assert_eq!(select(Some(&primary), &local).as_ref(), Some(&local));
        assert_eq!(select(None, &local).as_ref(), Some(&local));
        assert_eq!(select(Some(&primary), &primary), None);
        assert_eq!(select(Some(&primary), &dir), None);
        assert_eq!(super::select_local_dotnet(&dir, Some(&primary), local.clone(), |_| true), None);
    }

    #[test]
    fn commands_resolve_on_path_and_explicit_paths_under_root() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let name = if cfg!(windows) { "ngserver.cmd" } else { "ngserver" };
        std::fs::write(bin.join(name), "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let search = std::env::join_paths([&bin]).unwrap();
        assert_eq!(find_command("ngserver", &search, dir.path()), Some(bin.join(name)));
        assert_eq!(find_command("bin/ngserver", &search, dir.path()), Some(bin.join(name)));
        assert_eq!(find_command(bin.join(name).to_str().unwrap(), &search, dir.path()), Some(bin.join(name)));
        assert_eq!(find_command("absent", &search, dir.path()), None);
        for command in ["bin/ngserver", bin.join(name).to_str().unwrap()] {
            assert_eq!(find_command(command, OsStr::new(""), dir.path()), Some(bin.join(name)));
        }
    }

    #[cfg(unix)]
    #[test]
    fn non_executable_files_do_not_shadow_commands() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let dirs = [tmp.path().join("first"), tmp.path().join("second")];
        for (dir, mode) in dirs.iter().zip([0o644, 0o755]) {
            std::fs::create_dir(dir).unwrap();
            let file = dir.join("ngserver");
            std::fs::write(&file, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(mode)).unwrap();
        }
        let path = std::env::join_paths(&dirs).unwrap();
        assert_eq!(find_command("ngserver", &path, tmp.path()), Some(dirs[1].join("ngserver")));
        assert_eq!(find_command("first/ngserver", &path, tmp.path()), None);
    }

    #[cfg(unix)]
    #[test]
    fn search_dirs_put_the_process_path_first_and_shims_after_real_tools() {
        let shims = [PathBuf::from("/home/me/.local/share/mise/shims"), "/home/me/.asdf/shims".into()];
        let dirs = search_dirs(
            Some(OsStr::new("/usr/bin:.:node_modules/.bin:/opt/tools")),
            // nushell prints `$PATH` as is.
            Some(OsStr::new("$PATH:/opt/tools:/home/me/.asdf/shims")),
            None,
            Some(Path::new("/home/me")),
            &shims,
        );
        let at = |d: &str| dirs.iter().position(|p| p == Path::new(d)).unwrap();
        assert_eq!(dirs[..3], [PathBuf::from("/usr/bin"), "/opt/tools".into(), "/home/me/.asdf/shims".into()]);
        assert!(at("/home/me/.npm-global/bin") < at("/home/me/.pyenv/shims"));
        // Global .NET tools (fsautocomplete, csharp-ls) install here, off PATH.
        assert!(at("/home/me/.dotnet/tools") < at("/usr/local/bin"));
        // Homebrew rustup's proxies, after rustup-init's.
        assert!(at("/home/me/.cargo/bin") < at("/opt/homebrew/opt/rustup/bin"));
        assert!(at("/opt/homebrew/opt/rustup/bin") < at("/opt/homebrew/bin"));
        assert!(at("/home/me/.local/share/mise/shims") < at("/usr/local/bin"));
        assert!(dirs.iter().all(|d| d.is_absolute()));
        let unique: HashSet<&PathBuf> = dirs.iter().collect();
        assert_eq!(unique.len(), dirs.len());
        // A `:` can't be in a `PATH` entry: those below such a home are left out.
        let dirs = search_dirs(Some(OsStr::new("/usr/bin")), None, None, Some(Path::new("/home/a:b")), &[]);
        assert!(dirs.contains(&PathBuf::from("/usr/bin")) && !dirs.iter().any(|d| d.starts_with("/home/a:b")));
    }

    #[test]
    fn search_dirs_append_user_path_entries_once_after_the_inherited_path() {
        let (system, dup, usertool) =
            if cfg!(windows) { ("C:/system", "C:/dup", "C:/usertool") } else { ("/system", "/dup", "/usertool") };
        let home = Path::new(if cfg!(windows) { "C:/home/me" } else { "/home/me" });
        let join = |dirs: &[&str]| std::env::join_paths(dirs.iter().map(PathBuf::from)).unwrap();
        let inherited = join(&[system, dup]);
        let user = join(&[dup, usertool]);
        let dirs = search_dirs(Some(inherited.as_os_str()), None, Some(user.as_os_str()), Some(home), &[]);
        let at = |d: &str| dirs.iter().position(|p| p == Path::new(d)).unwrap();
        // User entries follow the inherited PATH, de-duplicated, ahead of the fallbacks.
        assert_eq!(dirs.iter().filter(|d| *d == Path::new(dup)).count(), 1);
        assert!(at(dup) < at(usertool));
        // And before this platform's home/system fallbacks.
        let fallback = dirs.iter().position(|d| d == &home.join(USER_DIRS[0])).unwrap();
        assert!(at(usertool) < fallback);
    }

    #[test]
    fn search_dirs_with_skips_missing_fallback_dirs_while_keeping_inherited_path() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let cargo_bin = home.join(".cargo/bin");
        let existing_shim = home.join("shims-present");
        let missing_shim = home.join("shims-missing");
        std::fs::create_dir_all(&cargo_bin).unwrap();
        std::fs::create_dir_all(&existing_shim).unwrap();
        let inherited_missing = home.join("from-user-path");
        let inherited = std::env::join_paths([&inherited_missing]).unwrap();

        let dirs = search_dirs_with(
            Some(inherited.as_os_str()),
            None,
            None,
            Some(home),
            &[existing_shim.clone(), missing_shim.clone()],
            |d| d.is_dir(),
        );
        assert!(dirs.contains(&inherited_missing), "inherited PATH entries stay untouched");
        assert!(dirs.contains(&cargo_bin), "existing fallback user dir is kept");
        assert!(dirs.contains(&existing_shim), "existing shim dir is kept");
        assert!(!dirs.contains(&missing_shim), "missing shim dir is skipped");
        assert!(!dirs.contains(&home.join(".bun/bin")), "missing fallback user dir is skipped");
    }

    #[test]
    fn nvm_versions_newest_first() {
        let dir = std::env::temp_dir().join(format!("openidea-nvm-{}", std::process::id()));
        for v in ["v9.11.2", "v20.9.0", "v22.1.0", "v20.10.0"] {
            std::fs::create_dir_all(dir.join(v).join("bin")).unwrap();
        }
        let bins = nvm_bins(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
        let names: Vec<_> = bins.iter().map(|b| b.parent().unwrap().file_name().unwrap().to_owned()).collect();
        assert_eq!(names, ["v22.1.0", "v20.10.0", "v20.9.0", "v9.11.2"]);
    }
}
