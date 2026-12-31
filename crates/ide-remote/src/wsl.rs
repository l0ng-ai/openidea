//! Run configurations on WSL run targets: rewritten into a local run of
//! `wsl.exe -d <distro> --cd <dir> --exec <program> <args>`, with the project's paths
//! and interpreters swapped for their Linux counterparts. The console, stdin, Stop and
//! test parsers then work as for any local run.

use crate::target::remote_command;
use ide_core::remote_settings::{RunTarget, RunTargetKind};
use ide_core::{IdeError, IdeResult};
use ide_run::RunConfig;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

/// Where the project is inside the target's distribution.
pub fn project_root(target: &RunTarget, root: &Path) -> IdeResult<String> {
    match target.project_root.trim().trim_end_matches('/') {
        "" if target.project_root.trim().starts_with('/') => Ok("/".into()),
        "" => ide_core::wsl::linux_path(root, target.distro.trim()).ok_or_else(|| {
            IdeError::invalid(format!(
                "Run target '{}' can't reach {} from WSL: set the project's Linux path in Settings › Run Targets",
                target.name,
                root.display()
            ))
        }),
        folder => Ok(folder.to_owned()),
    }
}

/// `file` on this machine as `target`'s WSL distribution names it: under `linux_root` when it is
/// inside `root`, else through its `/mnt/<drive>` or `\\wsl.localhost\<distro>` path.
pub fn linux_file(file: &Path, target: &RunTarget, root: &Path, linux_root: &str) -> IdeResult<String> {
    if let Ok(rel) = file.strip_prefix(root)
        && rel.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
    {
        let rel = crate::mapping::posix(rel);
        if rel.is_empty() {
            return Ok(linux_root.to_owned());
        }
        return Ok(format!("{}/{rel}", linux_root.trim_end_matches('/')));
    }
    ide_core::wsl::linux_path(file, target.distro.trim()).ok_or_else(|| {
        IdeError::invalid(format!("Run target '{}' can't reach {} from WSL", target.name, file.display()))
    })
}

/// The `wsl.exe` arguments that run `php args` in `target`'s distribution, in `cwd`, with
/// Xdebug off (as [`crate::docker::php_tool_args`] does for containers).
pub fn php_tool_args(target: &RunTarget, cwd: &str, args: &[String]) -> IdeResult<Vec<String>> {
    if target.kind != RunTargetKind::Wsl {
        return Err(IdeError::invalid(format!("Run target '{}' is not a WSL distribution", target.name)));
    }
    let distro = target.distro.trim();
    if !ide_core::wsl::is_valid_distro(distro) {
        return Err(IdeError::invalid(format!(
            "Run target '{}' has no WSL distribution; choose one in Settings › Run Targets",
            target.name
        )));
    }
    let php = match target.php.trim() {
        "" => "php",
        php => php,
    };
    let mut out: Vec<String> =
        ["-d", distro, "--cd", cwd, "--exec", "env", "XDEBUG_MODE=off", php].map(String::from).to_vec();
    out.extend(args.iter().cloned());
    Ok(out)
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
        if let Some(rest) =
            path.strip_prefix(linux_root).filter(|r| r.is_empty() || r.starts_with('/') || linux_root.is_empty())
        {
            return Some(ide_core::wsl::path_parts(rest).into_iter().fold(root.to_path_buf(), |p, c| p.join(c)));
        }
    }
    Some(ide_core::wsl::windows_path(path, target.distro.trim()))
}

fn is_java(command: &str) -> bool {
    let name = command.trim().rsplit(['/', '\\']).next().unwrap_or("");
    name.to_ascii_lowercase().trim_end_matches(".exe") == "java"
}

/// The `-cp` / `--module-path` values of `java` arguments as the distribution reads them:
/// each absolute entry outside the project through its `/mnt` path, joined with `:`.
/// Entries in the project stay as they are: `remote_command` maps them onto its folder there.
fn linux_path_lists(args: &[String], root: &Path, distro: &str) -> Vec<String> {
    let mut out = args.to_vec();
    for i in 1..out.len() {
        if !crate::target::PATH_LIST_FLAGS.contains(&out[i - 1].as_str()) || out[i].contains("${") {
            continue;
        }
        let entries: Vec<String> = out[i]
            .split(crate::target::classpath_separator())
            .filter(|e| !e.is_empty())
            .map(|e| {
                let path = Path::new(e);
                if path.starts_with(root) {
                    return e.to_owned();
                }
                match path.is_absolute().then(|| ide_core::wsl::linux_path(path, distro)).flatten() {
                    Some(linux) => linux,
                    None => e.replace('\\', "/"),
                }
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

/// `config` as a local run of `wsl_exe` that runs it in the target's distribution.
/// `file_env` holds the variables of the configuration's `.env` files, already read;
/// `inherited_wslenv` is this machine's `WSLENV`, kept for the distribution.
pub fn wsl_config(
    config: &RunConfig,
    target: &RunTarget,
    root: &Path,
    linux_root: &str,
    wsl_exe: &str,
    file_env: &BTreeMap<String, String>,
    inherited_wslenv: Option<&str>,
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
    // Outside the project `remote_command` falls back to the project folder: a folder of
    // this machine is reached through its own `/mnt` path instead.
    if let Some(dir) = config.cwd.as_ref().map(|d| d.to_path_buf()).filter(|d| d.is_absolute() && !d.starts_with(root))
    {
        command.cwd = ide_core::wsl::linux_path(&dir, distro).ok_or_else(|| {
            IdeError::invalid(format!(
                "Run target '{}' can't reach the working folder {} from WSL",
                target.name,
                dir.display()
            ))
        })?;
    }
    let mut env = file_env.clone();
    if ide_run::is_python_kind(&config.kind) {
        for (key, value) in ide_run::PYTHON_ENV {
            env.entry(key.into()).or_insert_with(|| value.into());
        }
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
        assert!(err.message.contains("set the project's Linux path"), "{}", err.message);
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
        let out =
            wsl_config(&c, &target(), Path::new("/work/proj"), "/mnt/c/proj", "wsl.exe", &files, Some("USERPROFILE/p"))
                .unwrap();
        assert_eq!(out.command, "wsl.exe");
        assert_eq!(
            out.args,
            ["-d", "Ubuntu-24.04", "--cd", "/mnt/c/proj/src", "--exec", "python3", "-u", "/mnt/c/proj/main.py", "a b"]
        );
        assert_eq!(out.env["DATA"], "/mnt/c/proj/data");
        assert_eq!(out.env["SECRET"], "s3");
        assert_eq!(out.env["PYTHONUNBUFFERED"], "1");
        assert_eq!(out.env["WSLENV"], "USERPROFILE/p:DATA:PYCHARM_HOSTED:PYTHONUNBUFFERED:SECRET");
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
            wsl_config(&shell, &target(), Path::new("proj"), "/mnt/c/proj", "wsl.exe", &BTreeMap::new(), None).unwrap();
        assert_eq!(out.args, ["-d", "Ubuntu-24.04", "--cd", "/mnt/c/proj", "--exec", "sh", "-c", "npm run dev"]);
        assert!(!out.env.contains_key("WSLENV"));

        let t = RunTarget { python: "/home/me/.venv/bin/python".into(), ..target() };
        let out =
            wsl_config(&config("python.exe", &["-V"]), &t, Path::new("proj"), "/p", "wsl.exe", &BTreeMap::new(), None)
                .unwrap();
        let path_first = r#"PATH="$0:$PATH" exec "$@""#;
        assert_eq!(
            &out.args[4..],
            ["--exec", "sh", "-c", path_first, "/home/me/.venv/bin", "/home/me/.venv/bin/python", "-V"],
            "the virtualenv's scripts come first on PATH"
        );
        let mut pytest = config("pytest", &["tests"]);
        pytest.kind = "pytest".into();
        let out = wsl_config(&pytest, &t, Path::new("proj"), "/p", "wsl.exe", &BTreeMap::new(), None).unwrap();
        assert_eq!(&out.args[9..], ["pytest", "tests"]);
    }

    #[test]
    fn a_configurations_wslenv_keeps_its_flags_and_an_outside_folder_is_refused() {
        let mut c = config("python", &[]);
        c.env.insert("WSLENV".into(), "DATA/p".into());
        c.env.insert("DATA".into(), "x".into());
        let out = wsl_config(&c, &target(), Path::new("proj"), "/p", "wsl.exe", &BTreeMap::new(), Some("A/u")).unwrap();
        assert_eq!(out.env["WSLENV"], "A/u:DATA/p:PYCHARM_HOSTED:PYTHONUNBUFFERED");
        c.env.insert("PATH".into(), "/here/bin:/usr/bin".into());
        let out = wsl_config(&c, &target(), Path::new("proj"), "/p", "wsl.exe", &BTreeMap::new(), None).unwrap();
        assert!(!out.env.contains_key("PATH") && !out.env["WSLENV"].contains("PATH"), "{:?}", out.env);
        // An absolute folder of this machine outside the project (`/elsewhere` has no `/mnt` path).
        let outside = if cfg!(windows) { r"\\server\share\x" } else { "/elsewhere" };
        c.cwd = Some(Path::new(outside).to_path_buf().into());
        let root = if cfg!(windows) { r"C:\proj" } else { "/proj" };
        let err = wsl_config(&c, &target(), Path::new(root), "/p", "wsl.exe", &BTreeMap::new(), None).unwrap_err();
        assert!(err.message.contains("can't reach the working folder"), "{}", err.message);
    }

    #[cfg(unix)]
    #[test]
    fn java_path_lists_are_joined_with_colons() {
        let args: Vec<String> = ["-cp", "out:lib/*", "-p", "/opt/mods", "Main"].map(String::from).to_vec();
        assert_eq!(linux_path_lists(&args, Path::new("/p"), "Ubuntu"), ["-cp", "out:lib/*", "-p", "/opt/mods", "Main"]);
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
    fn a_target_without_a_valid_distribution_is_refused() {
        for distro in ["", " ", "-u root", "a;b"] {
            let t = RunTarget { distro: distro.into(), ..target() };
            let err = wsl_config(&config("python", &[]), &t, Path::new("p"), "/p", "wsl.exe", &BTreeMap::new(), None)
                .unwrap_err();
            assert!(err.message.contains("no WSL distribution"), "{distro}: {}", err.message);
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_paths_are_mapped() {
        let root = Path::new(r"C:\work\proj");
        let linux = project_root(&target(), root).unwrap();
        let mut c = config(r"C:\work\proj\.venv\Scripts\python.exe", &[r"C:\work\proj\app\main.py"]);
        c.cwd = Some(Path::new(r"C:\work\proj\app").to_path_buf().into());
        let out = wsl_config(&c, &target(), root, &linux, "wsl.exe", &BTreeMap::new(), None).unwrap();
        assert_eq!(
            out.args,
            ["-d", "Ubuntu-24.04", "--cd", "/mnt/c/work/proj/app", "--exec", "python3", "/mnt/c/work/proj/app/main.py"]
        );
        let java = config(
            r"C:\jdk\bin\java.exe",
            &["-cp", r"C:\work\proj\out;D:\m2\a.jar;lib\*", "--module-path", r"C:\work\proj\mods", "app.Main"],
        );
        let out = wsl_config(&java, &target(), root, &linux, "wsl.exe", &BTreeMap::new(), None).unwrap();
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
        let out = wsl_config(&java, &custom, root, "/home/me/proj", "wsl.exe", &BTreeMap::new(), None).unwrap();
        assert_eq!(out.args[7], "/home/me/proj/out:/mnt/d/m2/a.jar", "project entries go to its folder there");
        c.cwd = Some(Path::new(r"D:\data").to_path_buf().into());
        let out = wsl_config(&c, &target(), root, &linux, "wsl.exe", &BTreeMap::new(), None).unwrap();
        assert_eq!(out.args[3], "/mnt/d/data", "a folder outside the project, through its /mnt path");
    }

    #[test]
    fn php_tool_runs_through_wsl_exe_without_xdebug() {
        let t = target();
        let args = ["/mnt/c/work/proj/vendor/bin/phpstan".to_owned(), "analyse".to_owned()];
        assert_eq!(
            php_tool_args(&t, "/mnt/c/work/proj", &args).unwrap(),
            [
                "-d",
                "Ubuntu-24.04",
                "--cd",
                "/mnt/c/work/proj",
                "--exec",
                "env",
                "XDEBUG_MODE=off",
                "php",
                "/mnt/c/work/proj/vendor/bin/phpstan",
                "analyse",
            ]
        );

        let custom_php = RunTarget { php: " /usr/bin/php8.3 ".into(), ..t.clone() };
        assert_eq!(php_tool_args(&custom_php, "/app", &args).unwrap()[7], "/usr/bin/php8.3");

        for kind in [RunTargetKind::Docker, RunTargetKind::Compose, RunTargetKind::Ssh] {
            let other = RunTarget { kind, name: "other".into(), ..t.clone() };
            let err = php_tool_args(&other, "/app", &args).unwrap_err();
            assert!(err.message.contains("not a WSL distribution"), "{kind:?}: {}", err.message);
        }

        for distro in ["", " ", "-u root"] {
            let bad = RunTarget { distro: distro.into(), ..t.clone() };
            let err = php_tool_args(&bad, "/app", &args).unwrap_err();
            assert!(err.message.contains("no WSL distribution"), "{distro}: {}", err.message);
        }
    }

    #[test]
    fn php_tool_files_map_to_linux_paths_inside_and_outside_the_project() {
        let t = target();
        let root = Path::new(r"C:\work\proj");
        assert_eq!(linux_file(root, &t, root, "/mnt/c/work/proj").unwrap(), "/mnt/c/work/proj");
        assert_eq!(
            linux_file(&root.join("src").join("A.php"), &t, root, "/mnt/c/work/proj").unwrap(),
            "/mnt/c/work/proj/src/A.php"
        );
        // Custom project_root in the target overrides the /mnt default for project files.
        assert_eq!(
            linux_file(&root.join("src").join("A.php"), &t, root, "/home/me/proj").unwrap(),
            "/home/me/proj/src/A.php"
        );
        assert_eq!(linux_file(&root.join("src").join("A.php"), &t, root, "/").unwrap(), "/src/A.php");
        // Files outside the project (such as a temporary copy for PHP-CS-Fixer or Pint).
        assert_eq!(
            linux_file(Path::new(r"C:\Users\me\AppData\Local\Temp\fix\A.php"), &t, root, "/home/me/proj").unwrap(),
            "/mnt/c/Users/me/AppData/Local/Temp/fix/A.php"
        );
        assert_eq!(
            linux_file(Path::new(r"\\wsl.localhost\Ubuntu-24.04\tmp\fix\A.php"), &t, root, "/home/me/proj").unwrap(),
            "/tmp/fix/A.php"
        );
        // Unreachable paths return a clear error.
        let err = linux_file(Path::new(r"\\server\share\A.php"), &t, root, "/home/me/proj").unwrap_err();
        assert!(err.message.contains("can't reach"), "{}", err.message);
        let err = linux_file(Path::new(r"\\wsl.localhost\Debian\tmp\A.php"), &t, root, "/home/me/proj").unwrap_err();
        assert!(err.message.contains("can't reach"), "{}", err.message);
    }
}
