//! Windows mise shims can expand even a short PATH past cmd.exe's limit.

use super::{exceeds_windows_cmd_limit, executable_names, find_executable_in, host_var_os, host_var_os_in};
use crate::CancellationToken;
use crate::cli_process::{CliTool, Decoding};
use crate::version_managers::{MISE, managers_with};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

type Environment = BTreeMap<String, String>;

/// Launchers that pass program and environment separately (JSON-RPC, agents).
pub fn resolve_mise_program(
    binary: &Path,
    cwd: &Path,
    env: &mut Vec<(String, String)>,
    cancel: Option<&CancellationToken>,
) -> Option<PathBuf> {
    let mut cmd = Command::new(binary);
    cmd.current_dir(cwd).envs(env.iter().map(|(k, v)| (k, v)));
    let (program, expanded) = resolve_mise_shim(&cmd, cancel)?;
    for (key, value) in expanded {
        env.retain(|(name, _)| !name.eq_ignore_ascii_case(&key));
        env.push((key, value));
    }
    Some(program)
}

/// Only bypass a recognised shim when mise would hand down an oversized PATH.
/// Call on a blocking thread, after setting the working directory and environment.
pub fn resolve_mise_shim(cmd: &Command, cancel: Option<&CancellationToken>) -> Option<(PathBuf, Environment)> {
    let program = Path::new(cmd.get_program());
    // The bounded queries below also use CliTool.
    if program.file_stem()?.eq_ignore_ascii_case("mise") || cancel.is_some_and(CancellationToken::is_cancelled) {
        return None;
    }
    let var = |key: &str| match cmd.get_envs().find(|(name, _)| name.eq_ignore_ascii_case(key)) {
        Some((_, value)) => value.map(OsStr::to_owned),
        None => match cmd.get_current_dir() {
            Some(dir) => host_var_os_in(dir, key),
            None => host_var_os(key),
        },
    };
    let binary = if program.components().count() == 1 {
        find_executable_in(program.to_str()?, &var("PATH")?, true, Some(".EXE"))?
    } else {
        program.to_owned()
    };
    let parent = binary.parent()?;
    if !parent.file_name()?.eq_ignore_ascii_case("shims") || !binary.is_file() {
        return None;
    }
    let home = var("HOME").or_else(|| var("USERPROFILE")).map(PathBuf::from);
    let manager = managers_with(&var, home.as_deref()).into_iter().find(|m| m.name == MISE)?;
    let shims = dunce::canonicalize(manager.shims()).ok()?;
    if dunce::canonicalize(parent).ok()? != shims {
        return None;
    }
    let mise = find_executable_in("mise.exe", &var("PATH")?, true, Some(".EXE"))?;
    let pathext = var("PATHEXT");
    mise_launch_target(&binary, &shims, pathext.as_deref().and_then(OsStr::to_str), |args| {
        let mut query = with_program(cmd, &mise);
        query.args(args);
        let result = CliTool::new("mise", Decoding::Utf8Lossy).run(query, Duration::from_secs(2), cancel).ok()?;
        result.success.then_some(result.stdout)
    })
}

fn with_program(cmd: &Command, program: &Path) -> Command {
    let mut next = Command::new(program);
    if let Some(dir) = cmd.get_current_dir() {
        next.current_dir(dir);
    }
    for (key, value) in cmd.get_envs() {
        match value {
            Some(value) => next.env(key, value),
            None => next.env_remove(key),
        };
    }
    next
}

pub(super) fn apply(cmd: &mut Command, program: &Path, expanded: Environment) {
    let mut next = with_program(cmd, program);
    next.args(cmd.get_args()).envs(expanded);
    *cmd = next;
}

fn mise_launch_target(
    binary: &Path,
    shims: &Path,
    pathext: Option<&str>,
    query: impl Fn(&[&str]) -> Option<String>,
) -> Option<(PathBuf, Environment)> {
    let expanded: Environment = serde_json::from_str(&query(&["env", "--json"])?).ok()?;
    let value = |name: &str| expanded.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str());
    if !exceeds_windows_cmd_limit(OsStr::new(value("PATH")?)) {
        return None;
    }
    let name = binary.file_stem()?.to_str()?;
    let output = query(&["which", "--", name])?;
    let target = Path::new(output.trim());
    if !target.is_absolute() {
        return None;
    }
    // npm puts a POSIX script beside its .cmd wrapper. PATHEXT can also list
    // file associations (.JS, .PS1) which Command cannot launch directly.
    let launchable = |path: &Path| {
        path.extension().is_some_and(|ext| ["com", "exe", "cmd", "bat"].iter().any(|e| ext.eq_ignore_ascii_case(e)))
    };
    let target = if launchable(target) {
        target.to_owned()
    } else {
        executable_names(target.file_name()?.to_str()?, true, value("PATHEXT").or(pathext))
            .into_iter()
            .filter(|name| !name.contains(['/', '\\']))
            .map(|name| target.with_file_name(name))
            .find(|p| launchable(p) && p.is_file())?
    };
    if !target.is_file() || dunce::canonicalize(&target).ok()?.starts_with(shims) {
        return None;
    }
    Some((target, expanded))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mise_uses_only_launchable_siblings_in_pathext_order() {
        let tmp = tempfile::tempdir().unwrap();
        let shims = tmp.path().join("shims");
        let bin = tmp.path().join("node_modules/.bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir(&shims).unwrap();
        let shims = dunce::canonicalize(shims).unwrap();
        let shim = shims.join("prettier.exe");
        let script = bin.join("prettier");
        let write = |path: &Path| std::fs::write(path, "").unwrap();
        write(&shim);
        write(&script);
        write(&bin.join("prettier.ps1"));
        let resolve = |target: &Path, pathext| {
            mise_launch_target(&shim, &shims, Some(pathext), |args| match args {
                ["env", "--json"] => Some(serde_json::json!({"Path": "x".repeat(8200)}).to_string()),
                ["which", "--", "prettier"] => Some(format!("{}\r\n", target.display())),
                _ => unreachable!(),
            })
            .map(|(p, _)| p)
        };
        assert_eq!(resolve(&script, ".PS1;.EXE;.CMD"), None);
        write(&bin.join("prettier.cmd"));
        write(&bin.join("prettier.exe"));
        write(&bin.join("prettier.bat"));
        assert_eq!(resolve(&script, ".PS1;.CMD;.EXE"), Some(bin.join("prettier.cmd")));
        assert_eq!(resolve(&script, ".EXE;.CMD"), Some(bin.join("prettier.exe")));
        assert_eq!(resolve(&script, ".BAT;.CMD"), Some(bin.join("prettier.bat")));
        assert_eq!(resolve(&bin.join("prettier.cmd"), ".EXE;.CMD"), Some(bin.join("prettier.cmd")));
        assert_eq!(resolve(&shim.with_extension(""), ".EXE"), None);
        assert_eq!(resolve(Path::new("prettier.cmd"), ".CMD"), None);
    }

    #[test]
    fn formatter_keeps_arguments_working_directory_and_environment() {
        let tmp = tempfile::tempdir().unwrap();
        let mut cmd = Command::new("prettier.exe");
        cmd.current_dir(tmp.path()).args(["--stdin-filepath", "a b.json"]).env("KEEP", "yes").env_remove("REMOVE");
        let target = tmp.path().join("prettier.cmd");
        apply(&mut cmd, &target, BTreeMap::from([("PATH".into(), "expanded".into())]));
        assert_eq!(cmd.get_program(), target);
        assert_eq!(cmd.get_current_dir(), Some(tmp.path()));
        assert!(cmd.get_args().eq(["--stdin-filepath", "a b.json"]));
        let env: BTreeMap<_, _> = cmd.get_envs().collect();
        assert_eq!(env[OsStr::new("KEEP")], Some(OsStr::new("yes")));
        assert_eq!(env[OsStr::new("REMOVE")], None);
        assert_eq!(env[OsStr::new("PATH")], Some(OsStr::new("expanded")));
    }

    #[cfg(unix)]
    #[test]
    fn prettier_shim_queries_mise_in_the_tool_environment() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let shims = root.join("shims");
        let bin = root.join("node_modules/.bin");
        std::fs::create_dir(&shims).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        let shim = shims.join("prettier.exe");
        std::fs::write(&shim, "").unwrap();
        let target = bin.join("prettier.cmd");
        std::fs::write(target.with_extension(""), "#!/bin/sh\n").unwrap();
        std::fs::write(&target, "").unwrap();
        let mise = root.join("mise.exe");
        std::fs::write(
            &mise,
            r#"#!/bin/sh
test -f node_modules/.bin/prettier.cmd || exit 1
case "$*" in
    "env --json") printf '%s' "$EXPANDED" ;;
    "which -- prettier") printf '%s' "$MISE_DATA_DIR/node_modules/.bin/prettier" ;;
    *) exit 1 ;;
esac
"#,
        )
        .unwrap();
        std::fs::set_permissions(&mise, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut cmd = Command::new("prettier");
        cmd.current_dir(root)
            .env("MISE_DATA_DIR", root)
            .env("PATH", std::env::join_paths([&shims, root]).unwrap())
            .env("PATHEXT", ".EXE;.CMD")
            .env("EXPANDED", serde_json::json!({"PATH":"x".repeat(8200)}).to_string());
        let (program, expanded) = resolve_mise_shim(&cmd, None).unwrap();
        assert_eq!(program, target);
        assert!(exceeds_windows_cmd_limit(OsStr::new(&expanded["PATH"])));
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(resolve_mise_shim(&cmd, Some(&cancelled)).is_none());
        std::fs::remove_file(target).unwrap();
        assert!(resolve_mise_shim(&cmd, None).is_none());
    }

    #[test]
    fn oversized_mise_path_is_applied_at_the_real_batch_launch() {
        let tmp = tempfile::tempdir().unwrap();
        let shims = tmp.path().join("shims");
        std::fs::create_dir(&shims).unwrap();
        let target = tmp.path().join("json-server.cmd");
        std::fs::write(&target, "@echo off\r\nset PATH\r\n").unwrap();
        let script = target.with_extension("");
        std::fs::write(&script, "#!/bin/sh\n").unwrap();
        let path = [r"C:\tool", "C:/tool/", r"C:\other"].repeat(400).join(";");
        assert!(exceeds_windows_cmd_limit(OsStr::new(&path)));

        let shim = shims.join("json-server.exe");
        assert!(
            mise_launch_target(&shim, &shims, None, |args| {
                assert_eq!(args, ["env", "--json"]);
                Some(serde_json::json!({"PATH": r"C:\tool"}).to_string())
            })
            .is_none()
        );
        let (resolved, env) = mise_launch_target(&shim, &shims, None, |args| match args {
            ["env", "--json"] => Some(serde_json::json!({"PATH": path, "CUSTOM": "project"}).to_string()),
            ["which", "--", "json-server"] => Some(format!("{}\n", script.display())),
            _ => panic!("unexpected mise arguments"),
        })
        .unwrap();
        assert_eq!(resolved, target);
        assert_eq!(env["PATH"], path);
        assert_eq!(env["CUSTOM"], "project");

        #[cfg(windows)]
        {
            let mut command = std::process::Command::new(resolved);
            let output = crate::process::prepare(command.envs(env)).output().unwrap();
            assert!(output.status.success());
            let stdout = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
            assert!(stdout.lines().any(|line| line == r"path=c:\tool;c:\other"), "{stdout}");
        }
    }
}
