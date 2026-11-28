//! Run configurations on WSL run targets: rewritten into a local run of
//! `wsl.exe -d <distro> --cd <dir> --exec <program> <args>`, with the project's paths
//! and interpreters swapped for their Linux counterparts. The console, stdin, Stop and
//! test parsers then work as for any local run.

use crate::target::remote_command;
use ide_core::remote_settings::RunTarget;
use ide_core::{IdeError, IdeResult};
use ide_run::RunConfig;
use std::collections::BTreeMap;
use std::path::Path;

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
    let command = remote_command(config, target, root, linux_root);
    let mut env = file_env.clone();
    if ide_run::is_python_kind(&config.kind) && !command.env.contains_key("PYTHONUNBUFFERED") {
        env.insert("PYTHONUNBUFFERED".into(), "1".into());
    }
    env.extend(command.env.clone());
    let mut args: Vec<String> = ["-d", distro, "--cd", &command.cwd, "--exec"].map(String::from).to_vec();
    match command.shell_line {
        Some(line) => args.extend(["sh".into(), "-c".into(), line]),
        None => {
            args.push(command.program);
            args.extend(command.args);
        }
    }
    // Values cross into the distribution through the environment (`WSLENV` lists the
    // names), so they stay out of the command line echoed in the console.
    let wslenv: Vec<&str> = inherited_wslenv
        .into_iter()
        .flat_map(|v| v.split(':'))
        .filter(|n| !n.is_empty())
        .chain(env.keys().map(String::as_str))
        .collect();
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
            wsl_config(&shell, &target(), Path::new("proj"), "/mnt/c/proj", "wsl.exe", &BTreeMap::new(), None).unwrap();
        assert_eq!(out.args, ["-d", "Ubuntu-24.04", "--cd", "/mnt/c/proj", "--exec", "sh", "-c", "npm run dev"]);
        assert!(!out.env.contains_key("WSLENV"));

        let t = RunTarget { python: "/home/me/.venv/bin/python".into(), ..target() };
        let out =
            wsl_config(&config("python.exe", &["-V"]), &t, Path::new("proj"), "/p", "wsl.exe", &BTreeMap::new(), None)
                .unwrap();
        assert_eq!(&out.args[4..], ["--exec", "/home/me/.venv/bin/python", "-V"]);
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
    }
}
