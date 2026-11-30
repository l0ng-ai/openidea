//! Run configurations on WSL run targets: rewritten into a local run of
//! `wsl.exe -d <distro> --cd <dir> --exec <program> <args>`, with the project's paths
//! and interpreters swapped for their Linux counterparts. The console, stdin, Stop and
//! test parsers then work as for any local run.

use crate::target::remote_command;
use ide_core::remote_settings::RunTarget;
use ide_core::{IdeError, IdeResult};
use ide_run::RunConfig;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Where the project is inside the target's distribution.
pub fn project_root(target: &RunTarget, root: &Path) -> IdeResult<String> {
    match target.project_root.trim().trim_end_matches('/') {
        "" if target.project_root.trim().starts_with('/') => Ok("/".into()),
        "" => ide_core::wsl::linux_path(root, target.distro.trim()).ok_or_else(|| {
            IdeError::invalid(format!(
                "Run target '{}' can't reach {} from WSL: set its Project folder in WSL in Settings › Run Targets",
                target.name,
                root.display()
            ))
        }),
        folder => Ok(folder.to_owned()),
    }
}

/// The file on this machine of a path a run in the target's distribution printed (a
/// traceback line): in the project, on a drive under `/mnt/<drive>`, else in the
/// distribution's own file system (`\\wsl.localhost\<distro>`).
pub fn local_file(path: &str, target: &RunTarget, root: &Path) -> Option<PathBuf> {
    if !path.starts_with('/') {
        return None;
    }
    if let Ok(linux_root) = project_root(target, root) {
        let linux_root = linux_root.trim_end_matches('/');
        // A `..` leaving the project reads the path where it leads instead.
        if let Some(parts) = path
            .strip_prefix(linux_root)
            .filter(|r| r.is_empty() || r.starts_with('/') || linux_root.is_empty())
            .and_then(ide_core::wsl::path_parts)
        {
            return Some(parts.into_iter().fold(root.to_path_buf(), |p, c| p.join(c)));
        }
    }
    ide_core::wsl::windows_path(path, target.distro.trim())
}

/// The part of `path` (a path of this machine) after the project folder `root`, as `/a/b`
/// (`""` for the folder itself). Windows paths are compared through their Linux paths, so
/// the result is the same whichever system builds and tests this.
fn in_project(path: &Path, root: &Path, distro: &str) -> Option<String> {
    let linux = |p: &Path| ide_core::wsl::linux_path(p, distro);
    if let (Some(path), Some(root)) = (linux(path), linux(root)) {
        let root = root.trim_end_matches('/');
        return path.strip_prefix(root).filter(|r| r.is_empty() || r.starts_with('/')).map(str::to_owned);
    }
    let rel = path.strip_prefix(root).ok()?;
    Some(rel.components().map(|c| format!("/{}", c.as_os_str().to_string_lossy())).collect())
}

/// The Stop line (run by this machine's shell) that ends a debug run's program in `distro`,
/// found by its bootstrap and unique `port` (`[.]` keeps the matcher from matching itself).
/// A distribution without `pkill` (no procps) reads `/proc` instead; `pkill` finding nothing
/// takes that path too, which then finds nothing either.
fn debug_stop_command(wsl_exe: &str, distro: &str, port: u16) -> String {
    let pattern = format!("openidea_debug[.]py {port} ");
    format!(
        "{wsl_exe} -d {distro} --exec pkill -TERM -f \"{pattern}\" || {wsl_exe} -d {distro} --exec sh -c \"for d in /proc/[0-9]*; do tr '\\0' ' ' <$d/cmdline 2>/dev/null | grep -q -- '{pattern}' && kill -TERM ${{d#/proc/}}; done; true\""
    )
}

fn is_java(command: &str) -> bool {
    let name = command.trim().rsplit(['/', '\\']).next().unwrap_or("");
    name.to_ascii_lowercase().trim_end_matches(".exe") == "java"
}

/// The `-cp` / `--module-path` values of `java` arguments as the distribution reads them:
/// each absolute entry outside the project through its `/mnt` path, joined with `:`.
/// Entries in the project stay as they are: `remote_command` maps them onto its folder there.
///
/// Only the arguments themselves are mapped: an `@argfile` keeps its name, so the paths
/// written in that file must already be ones the distribution can read.
fn linux_path_lists(args: &[String], root: &Path, distro: &str) -> Vec<String> {
    let mut out = args.to_vec();
    for i in 1..out.len() {
        // A value with a `${…}` macro is not a path list yet: it is expanded after this, and
        // splitting it here could cut a macro in two. `remote_command` still maps the project.
        if !crate::target::PATH_LIST_FLAGS.contains(&out[i - 1].as_str()) || out[i].contains("${") {
            continue;
        }
        // Written on Windows, the only system with WSL: `;` between entries, whatever system
        // builds and tests this.
        let entries: Vec<String> = out[i]
            .split(';')
            .filter(|e| !e.is_empty())
            .map(|e| {
                let path = Path::new(e);
                if in_project(path, root, distro).is_some() {
                    return e.to_owned();
                }
                // `None` for a relative entry (`lib\*`) as for an unreachable one.
                ide_core::wsl::linux_path(path, distro).unwrap_or_else(|| e.replace('\\', "/"))
            })
            .collect();
        out[i] = entries.join(":");
    }
    out
}

/// The target's Python: its own, or `python3` on the distribution's `PATH`.
pub fn python(target: &RunTarget) -> &str {
    match target.python.trim() {
        "" => "python3",
        python => python,
    }
}

/// Run with `sh -c` in a distribution, the project's Linux folder as `$1`: prints the
/// Pythons found there, one path a line.
pub const FIND_PYTHONS: &str = r#"for p in "$(command -v python3)" "$(command -v python)" /usr/bin/python3* /usr/local/bin/python3* "$HOME"/.pyenv/versions/*/bin/python "$1/.venv/bin/python" "$1/venv/bin/python"; do case "$p" in *-config) continue ;; esac; [ -f "$p" ] && [ -x "$p" ] && echo "$p"; done; true"#;

/// The paths [`FIND_PYTHONS`] printed, without repeats and without the tools named after
/// Python (`python3-pytest`, `python3.12-config`).
pub fn parse_pythons(out: &str) -> Vec<String> {
    let interpreter = |path: &str| {
        let name = path.rsplit('/').next().unwrap_or("");
        let version = name.strip_prefix("python").unwrap_or("-");
        version.chars().all(|c| c.is_ascii_digit() || c == '.')
    };
    let mut found: Vec<String> = Vec::new();
    for line in out.lines().map(str::trim).filter(|l| l.starts_with('/') && interpreter(l)) {
        if !found.iter().any(|f| f == line) {
            found.push(line.to_owned());
        }
    }
    found
}

/// A debug run in WSL: the Python program starts under the container debugger's bootstrap
/// ([`crate::docker::DEBUG_BOOTSTRAP`]), which waits for the debugger on `port` on the
/// distribution's loopback interface; WSL forwards it to this machine's.
pub struct WslDebug {
    pub port: u16,
    /// The bootstrap as the distribution reads it (`/mnt/c/…/openidea_debug.py`).
    pub bootstrap: String,
    /// The folder of the IDE's debugpy as the distribution reads it, used when it has none.
    pub debugpy: Option<String>,
}

/// `config` as a local run of `wsl_exe` that runs it in the target's distribution.
/// `file_env` holds the variables of the configuration's `.env` files, already read;
/// `inherited_wslenv` is this machine's `WSLENV`. `wsl.exe` reads only the run's `WSLENV`,
/// which replaces that one, so its names are listed first: what a `wsl.exe` typed in a
/// terminal here passes on, the run passes on too.
#[allow(clippy::too_many_arguments)]
pub fn wsl_config(
    config: &RunConfig,
    target: &RunTarget,
    root: &Path,
    linux_root: &str,
    wsl_exe: &str,
    file_env: &BTreeMap<String, String>,
    inherited_wslenv: Option<&str>,
    debug: Option<&WslDebug>,
) -> IdeResult<RunConfig> {
    let distro = target.distro.trim();
    if !ide_core::wsl::is_valid_distro(distro) {
        return Err(IdeError::invalid(format!(
            "Run target '{}' has no WSL distribution; choose one in Settings › Run Targets",
            target.name
        )));
    }
    let mut command = if is_java(&config.command) {
        let mut java = config.clone();
        java.args = linux_path_lists(&config.args, root, distro);
        remote_command(&java, target, root, linux_root)
    } else {
        remote_command(config, target, root, linux_root)
    };
    // A folder of this machine outside the project is reached through its own `/mnt` path
    // (`remote_command` would fall back to the project folder).
    if let Some(dir) = config.cwd.as_ref().map(|d| d.to_path_buf()) {
        if let Some(rest) = in_project(&dir, root, distro) {
            command.cwd = format!("{}{rest}", linux_root.trim_end_matches('/'));
            if command.cwd.is_empty() {
                command.cwd = "/".into();
            }
        } else if let Some(linux) = ide_core::wsl::linux_path(&dir, distro) {
            command.cwd = linux;
        } else if dir.is_absolute() {
            return Err(IdeError::invalid(format!(
                "Run target '{}' can't reach the working folder {} from WSL",
                target.name,
                dir.display()
            )));
        }
    }
    let mut env = file_env.clone();
    if let Some(debug) = debug {
        if command.shell_line.is_some() {
            return Err(IdeError::invalid(format!(
                "'{}' is a shell command line: only a Python script, module or console script can be debugged in WSL. Set Command to the Python executable and put the script or -m module in Arguments",
                config.name
            )));
        }
        let line = crate::docker::debug_command(
            &command.program,
            &command.args,
            target,
            debug.port,
            linux_root,
            &debug.bootstrap,
        )?;
        let (program, args) = line.split_first().expect("a debug command line starts with the interpreter");
        (command.program, command.args) = (program.clone(), args.to_vec());
        env.insert("OPENIDEA_DEBUG_HOST".into(), "127.0.0.1".into());
        if let Some(lib) = &debug.debugpy {
            env.insert("OPENIDEA_DEBUGPY_LIB".into(), lib.clone());
        }
    }
    if ide_run::is_python_kind(&config.kind) && !command.env.contains_key("PYTHONUNBUFFERED") {
        env.insert("PYTHONUNBUFFERED".into(), "1".into());
    }
    env.extend(command.env.clone());
    // The distribution keeps its own `PATH`: a value here is this machine's, or a `.env`
    // `PATH=$PATH:…` already expanded against it.
    env.remove("PATH");
    let mut args: Vec<String> = ["-d", distro, "--cd", &command.cwd, "--exec"].map(String::from).to_vec();
    // A Python run finds the console scripts next to the target's interpreter (a virtualenv's
    // `pytest`) first, as a local run with the project interpreter does.
    let scripts = (ide_run::is_python_kind(&config.kind) && target.python.trim().starts_with('/'))
        .then(|| target.python.trim().rsplit_once('/').map(|(dir, _)| dir.to_owned()))
        .flatten()
        .filter(|dir| !dir.is_empty());
    match (command.shell_line, scripts) {
        (Some(line), None) => args.extend(["sh".into(), "-c".into(), line]),
        (Some(line), Some(dir)) => args.extend(["sh".into(), "-c".into(), format!("PATH=\"$0:$PATH\"; {line}"), dir]),
        (None, None) => {
            args.push(command.program);
            args.extend(command.args);
        }
        (None, Some(dir)) => {
            args.extend(["sh".into(), "-c".into(), r#"PATH="$0:$PATH" exec "$@""#.into(), dir, command.program]);
            args.extend(command.args);
        }
    }
    // Values cross into the distribution through the environment (`WSLENV` lists the
    // names), so they stay out of the command line echoed in the console. The configuration's
    // own `WSLENV` entries (`FOO/p`) are kept with their flags.
    let own = env.remove("WSLENV");
    let mut wslenv: Vec<&str> = inherited_wslenv
        .into_iter()
        .chain(own.as_deref())
        .flat_map(|v| v.split(':'))
        .filter(|n| !n.is_empty())
        .collect();
    let listed = |name: &str, list: &[&str]| list.iter().any(|n| n.split('/').next() == Some(name));
    for name in env.keys() {
        if !listed(name, &wslenv) {
            wslenv.push(name);
        }
    }
    let wslenv = wslenv.join(":");
    if !wslenv.is_empty() {
        env.insert("WSLENV".into(), wslenv);
    }
    let mut out = config.clone();
    // Killing `wsl.exe` here may leave the program running in the distribution, holding the
    // port: Stop first ends the debugged one there, found by its bootstrap and unique port.
    if let Some(d) = debug {
        out.extras.stop_command = Some(debug_stop_command(wsl_exe, distro, d.port));
    }
    out.command = wsl_exe.to_owned();
    out.args = args;
    out.cwd = Some(root.to_path_buf().into());
    out.env = env;
    let extras = &mut out.extras;
    extras.target = None;
    extras.env_files.clear();
    // `wsl.exe` needs this machine's environment; the distribution gets only `WSLENV`'s names.
    extras.include_system_env = true;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::remote_settings::RunTargetKind;

    fn target() -> RunTarget {
        RunTarget { kind: RunTargetKind::Wsl, name: "wsl".into(), distro: "Ubuntu-24.04".into(), ..Default::default() }
    }

    fn config(command: &str, args: &[&str]) -> RunConfig {
        RunConfig {
            id: "app".into(),
            name: "app".into(),
            kind: "python".into(),
            command: command.into(),
            args: args.iter().map(|a| (*a).to_owned()).collect(),
            cwd: None,
            env: BTreeMap::new(),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        }
    }

    #[test]
    fn the_project_root_is_the_targets_or_its_mnt_path() {
        let t = target();
        assert_eq!(project_root(&t, Path::new(r"C:\work\proj")).unwrap(), "/mnt/c/work/proj");
        assert_eq!(project_root(&t, Path::new(r"\\wsl.localhost\Ubuntu-24.04\home\me\p")).unwrap(), "/home/me/p");
        let err = project_root(&t, Path::new(r"\\server\share\p")).unwrap_err();
        assert!(err.message.contains("set its Project folder in WSL"), "{}", err.message);
        let custom = RunTarget { project_root: " /c/work/proj/ ".into(), ..t.clone() };
        assert_eq!(project_root(&custom, Path::new(r"\\server\share\p")).unwrap(), "/c/work/proj");
        let slash = RunTarget { project_root: "/".into(), ..t };
        assert_eq!(project_root(&slash, Path::new("x")).unwrap(), "/");
    }

    // Unix paths are not absolute on Windows; `windows_paths_are_mapped` covers Windows.
    #[cfg(unix)]
    #[test]
    fn a_program_runs_through_wsl_exe_with_its_variables_by_name() {
        let mut c = config("/work/proj/.venv/bin/python", &["-u", "/work/proj/main.py", "a b"]);
        c.cwd = Some(Path::new("/work/proj/src").to_path_buf().into());
        c.env.insert("DATA".into(), "/work/proj/data".into());
        c.extras.target = Some("t".into());
        c.extras.env_files = vec![".env".into()];
        let files = BTreeMap::from([("SECRET".to_owned(), "s3".to_owned())]);
        let out = wsl_config(
            &c,
            &target(),
            Path::new("/work/proj"),
            "/mnt/c/proj",
            "wsl.exe",
            &files,
            Some("USERPROFILE/p"),
            None,
        )
        .unwrap();
        assert_eq!(out.command, "wsl.exe");
        assert_eq!(
            out.args,
            ["-d", "Ubuntu-24.04", "--cd", "/mnt/c/proj/src", "--exec", "python3", "-u", "/mnt/c/proj/main.py", "a b"]
        );
        assert_eq!(out.env["DATA"], "/mnt/c/proj/data");
        assert_eq!(out.env["SECRET"], "s3");
        assert_eq!(out.env["PYTHONUNBUFFERED"], "1");
        assert_eq!(out.env["WSLENV"], "USERPROFILE/p:DATA:PYTHONUNBUFFERED:SECRET");
        assert_eq!(out.cwd.as_ref().map(|p| p.to_path_buf()), Some(Path::new("/work/proj").to_path_buf()));
        assert_eq!(out.extras.target, None);
        assert!(out.extras.env_files.is_empty());
        assert!(out.extras.include_system_env);
    }

    #[test]
    fn a_shell_line_runs_in_sh_and_the_targets_interpreter_is_used() {
        let mut shell = config("npm run dev", &[]);
        shell.kind = "shell".into();
        let out =
            wsl_config(&shell, &target(), Path::new("proj"), "/mnt/c/proj", "wsl.exe", &BTreeMap::new(), None, None)
                .unwrap();
        assert_eq!(out.args, ["-d", "Ubuntu-24.04", "--cd", "/mnt/c/proj", "--exec", "sh", "-c", "npm run dev"]);
        assert!(!out.env.contains_key("WSLENV"));

        let t = RunTarget { python: "/home/me/.venv/bin/python".into(), ..target() };
        let out = wsl_config(
            &config("python.exe", &["-V"]),
            &t,
            Path::new("proj"),
            "/p",
            "wsl.exe",
            &BTreeMap::new(),
            None,
            None,
        )
        .unwrap();
        let path_first = r#"PATH="$0:$PATH" exec "$@""#;
        assert_eq!(
            &out.args[4..],
            ["--exec", "sh", "-c", path_first, "/home/me/.venv/bin", "/home/me/.venv/bin/python", "-V"],
            "the virtualenv's scripts come first on PATH"
        );
        let mut pytest = config("pytest", &["tests"]);
        pytest.kind = "pytest".into();
        let out = wsl_config(&pytest, &t, Path::new("proj"), "/p", "wsl.exe", &BTreeMap::new(), None, None).unwrap();
        assert_eq!(&out.args[9..], ["pytest", "tests"]);
    }

    #[test]
    fn a_configurations_wslenv_keeps_its_flags_and_an_outside_folder_is_refused() {
        let mut c = config("python", &[]);
        c.env.insert("WSLENV".into(), "DATA/p".into());
        c.env.insert("DATA".into(), "x".into());
        let out =
            wsl_config(&c, &target(), Path::new("proj"), "/p", "wsl.exe", &BTreeMap::new(), Some("A/u"), None).unwrap();
        assert_eq!(out.env["WSLENV"], "A/u:DATA/p:PYTHONUNBUFFERED");
        c.env.insert("PATH".into(), "/here/bin:/usr/bin".into());
        let out = wsl_config(&c, &target(), Path::new("proj"), "/p", "wsl.exe", &BTreeMap::new(), None, None).unwrap();
        assert!(!out.env.contains_key("PATH") && !out.env["WSLENV"].contains("PATH"), "{:?}", out.env);
        // An absolute folder of this machine outside the project (`/elsewhere` has no `/mnt` path).
        let outside = if cfg!(windows) { r"\\server\share\x" } else { "/elsewhere" };
        c.cwd = Some(Path::new(outside).to_path_buf().into());
        let root = if cfg!(windows) { r"C:\proj" } else { "/proj" };
        let err =
            wsl_config(&c, &target(), Path::new(root), "/p", "wsl.exe", &BTreeMap::new(), None, None).unwrap_err();
        assert!(err.message.contains("can't reach the working folder"), "{}", err.message);
    }

    #[test]
    fn java_path_lists_are_joined_with_colons() {
        let args: Vec<String> = ["-cp", r"out;lib\*", "-p", r"E:\mods", "@argfile", "Main"].map(String::from).to_vec();
        assert_eq!(
            linux_path_lists(&args, Path::new(r"C:\p"), "Ubuntu"),
            ["-cp", "out:lib/*", "-p", "/mnt/e/mods", "@argfile", "Main"],
            "an argfile keeps its name"
        );
        assert!(is_java("/usr/lib/jvm/bin/java") && is_java(r"C:\jdk\bin\JAVA.EXE") && !is_java("javac"));
    }

    #[test]
    fn printed_paths_lead_back_to_files_here() {
        let t = RunTarget { project_root: "/mnt/c/work/proj".into(), ..target() };
        let root = Path::new("proj-here");
        assert_eq!(local_file("/mnt/c/work/proj/app/main.py", &t, root), Some(root.join("app").join("main.py")));
        assert_eq!(
            local_file("/mnt/d/lib/x.py", &t, root),
            Some(PathBuf::from("D:\\").join("lib").join("x.py")),
            "another drive"
        );
        assert_eq!(
            local_file("/usr/lib/python3/dist-packages/a.py", &t, root),
            Some(
                ide_core::wsl::share_root("Ubuntu-24.04")
                    .join("usr")
                    .join("lib")
                    .join("python3")
                    .join("dist-packages")
                    .join("a.py")
            )
        );
        assert_eq!(
            local_file("/mnt/c/work/proj2/a.py", &t, root),
            Some(PathBuf::from("C:\\").join("work").join("proj2").join("a.py"))
        );
        assert_eq!(local_file("main.py", &t, root), None);
        assert_eq!(local_file("/mnt/c/work/proj/app/../lib/a.py", &t, root), Some(root.join("lib").join("a.py")));
    }

    #[test]
    fn pythons_are_listed_once_and_python3_is_the_default() {
        let out = "/usr/bin/python3\n\n/usr/bin/python3\n/usr/bin/python3.12\nsh: 1: bad\n/usr/bin/python3-pytest\n\
                   /usr/bin/python3.12-config\n/mnt/c/p/.venv/bin/python\r\n";
        assert_eq!(parse_pythons(out), ["/usr/bin/python3", "/usr/bin/python3.12", "/mnt/c/p/.venv/bin/python"]);
        assert_eq!(python(&target()), "python3");
        assert_eq!(python(&RunTarget { python: " /opt/py/bin/python ".into(), ..target() }), "/opt/py/bin/python");
    }

    // The script itself, in this machine's `sh`.
    #[cfg(unix)]
    #[test]
    fn the_python_finder_lists_a_venv_of_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join(".venv/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let python = bin.join("python");
        std::fs::write(&python, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&python, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let out = std::process::Command::new("sh").args(["-c", FIND_PYTHONS, "sh"]).arg(dir.path()).output().unwrap();
        assert!(out.status.success());
        let found = parse_pythons(&String::from_utf8_lossy(&out.stdout));
        assert!(found.contains(&python.to_string_lossy().into_owned()), "{found:?}");
        assert!(found.iter().all(|p| !p.ends_with("-config")), "{found:?}");
    }

    #[test]
    fn a_debug_run_starts_the_program_under_the_bootstrap() {
        let debug = WslDebug {
            port: 5678,
            bootstrap: "/mnt/c/data/openidea_debug.py".into(),
            debugpy: Some("/mnt/c/tools/debugpy".into()),
        };
        let run = |c: &RunConfig| {
            wsl_config(c, &target(), Path::new("proj"), "/p", "wsl.exe", &BTreeMap::new(), None, Some(&debug))
        };
        let out = run(&config("python", &["main.py", "x"])).unwrap();
        let bootstrap = ["/mnt/c/data/openidea_debug.py", "5678", "/p"];
        assert_eq!(&out.args[4..6], ["--exec", "python3"]);
        assert_eq!(&out.args[6..9], bootstrap);
        assert_eq!(&out.args[9..], ["main.py", "x"]);
        assert_eq!(out.env["OPENIDEA_DEBUG_HOST"], "127.0.0.1", "the distribution's loopback only");
        assert_eq!(
            out.extras.stop_command.as_deref(),
            Some(concat!(
                r#"wsl.exe -d Ubuntu-24.04 --exec pkill -TERM -f "openidea_debug[.]py 5678 ""#,
                r#" || wsl.exe -d Ubuntu-24.04 --exec sh -c "for d in /proc/[0-9]*; do tr '\0' ' ' <$d/cmdline"#,
                r#" 2>/dev/null | grep -q -- 'openidea_debug[.]py 5678 ' && kill -TERM ${d#/proc/}; done; true""#
            )),
            "Stop ends the program in the distribution"
        );
        assert_eq!(out.env["OPENIDEA_DEBUGPY_LIB"], "/mnt/c/tools/debugpy");
        assert!(out.env["WSLENV"].split(':').any(|n| n == "OPENIDEA_DEBUGPY_LIB"));

        let mut pytest = config("pytest", &["tests"]);
        pytest.kind = "pytest".into();
        let out = run(&pytest).unwrap();
        assert_eq!(&out.args[5..], ["python3", bootstrap[0], bootstrap[1], bootstrap[2], "-m", "pytest", "tests"]);

        let mut shell = config("make test", &[]);
        shell.kind = "shell".into();
        assert!(run(&shell).unwrap_err().message.contains("shell command line"));
    }

    #[test]
    fn a_target_without_a_valid_distribution_is_refused() {
        for distro in ["", " ", "-u root", "a;b"] {
            let t = RunTarget { distro: distro.into(), ..target() };
            let err =
                wsl_config(&config("python", &[]), &t, Path::new("p"), "/p", "wsl.exe", &BTreeMap::new(), None, None)
                    .unwrap_err();
            assert!(err.message.contains("no WSL distribution"), "{distro}: {}", err.message);
        }
    }

    // Windows paths are compared through their Linux paths, so this runs on every system.
    #[test]
    fn windows_paths_are_mapped() {
        let root = Path::new(r"C:\work\proj");
        let linux = project_root(&target(), root).unwrap();
        let mut c = config(r"C:\work\proj\.venv\Scripts\python.exe", &[r"C:\work\proj\app\main.py"]);
        c.cwd = Some(Path::new(r"C:\work\proj\app").to_path_buf().into());
        let out = wsl_config(&c, &target(), root, &linux, "wsl.exe", &BTreeMap::new(), None, None).unwrap();
        assert_eq!(
            out.args,
            ["-d", "Ubuntu-24.04", "--cd", "/mnt/c/work/proj/app", "--exec", "python3", "/mnt/c/work/proj/app/main.py"]
        );
        let java = config(
            r"C:\jdk\bin\java.exe",
            &["-cp", r"C:\work\proj\out;D:\m2\a.jar;lib\*", "--module-path", r"C:\work\proj\mods", "app.Main"],
        );
        let out = wsl_config(&java, &target(), root, &linux, "wsl.exe", &BTreeMap::new(), None, None).unwrap();
        assert_eq!(
            &out.args[4..],
            [
                "--exec",
                "java",
                "-cp",
                "/mnt/c/work/proj/out:/mnt/d/m2/a.jar:lib/*",
                "--module-path",
                "/mnt/c/work/proj/mods",
                "app.Main"
            ]
        );
        let custom = RunTarget { project_root: "/home/me/proj".into(), ..target() };
        let java = config(r"C:\jdk\bin\java.exe", &["-cp", r"C:\work\proj\out;D:\m2\a.jar", "app.Main"]);
        let out = wsl_config(&java, &custom, root, "/home/me/proj", "wsl.exe", &BTreeMap::new(), None, None).unwrap();
        assert_eq!(out.args[7], "/home/me/proj/out:/mnt/d/m2/a.jar", "project entries go to its folder there");
        c.cwd = Some(Path::new(r"D:\data").to_path_buf().into());
        let out = wsl_config(&c, &target(), root, &linux, "wsl.exe", &BTreeMap::new(), None, None).unwrap();
        assert_eq!(out.args[3], "/mnt/d/data", "a folder outside the project, through its /mnt path");
        c.cwd = Some(Path::new(r"C:\work\proj\app").to_path_buf().into());
        let out = wsl_config(&c, &custom, root, "/home/me/proj", "wsl.exe", &BTreeMap::new(), None, None).unwrap();
        assert_eq!(out.args[3], "/home/me/proj/app", "a folder in the project, in its folder there");
        c.cwd = Some(Path::new(r"C:\work\proj2").to_path_buf().into());
        let out = wsl_config(&c, &custom, root, "/home/me/proj", "wsl.exe", &BTreeMap::new(), None, None).unwrap();
        assert_eq!(out.args[3], "/mnt/c/work/proj2", "a sibling of the project is not in it");
    }

    #[test]
    fn this_machines_wslenv_is_passed_on_with_the_runs() {
        // `wsl.exe` reads only the run's `WSLENV`: without this machine's names first, a value
        // shared with every WSL command (`setx WSLENV USERPROFILE/p`) would not reach the run.
        let mut c = config("python", &[]);
        c.env.insert("DATA".into(), "x".into());
        let run = |inherited| {
            wsl_config(&c, &target(), Path::new("proj"), "/p", "wsl.exe", &BTreeMap::new(), inherited, None)
                .unwrap()
                .env
        };
        assert_eq!(run(Some("USERPROFILE/p:DATA/u"))["WSLENV"], "USERPROFILE/p:DATA/u:PYTHONUNBUFFERED");
        assert_eq!(run(None)["WSLENV"], "DATA:PYTHONUNBUFFERED");
        assert_eq!(run(Some(""))["WSLENV"], "DATA:PYTHONUNBUFFERED");
    }
}
