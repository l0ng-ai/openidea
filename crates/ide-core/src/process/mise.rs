//! Windows mise shims can expand even a short PATH past cmd.exe's limit.

use super::{
    exceeds_windows_cmd_limit, executable_names, find_executable_in, host_var_os, host_var_os_in, npm_cmd_shim,
};
use crate::CancellationToken;
use crate::cli_process::{CliTool, Decoding};
use crate::version_managers::{MISE, managers_with};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

type Environment = BTreeMap<String, String>;

pub struct MiseProgram {
    pub executable: PathBuf,
    /// For npm, literal Node flags followed by the entry script. Empty for native tools.
    pub prefix_args: Vec<String>,
}

impl MiseProgram {
    pub fn prepend_to(self, args: &mut Vec<String>) -> PathBuf {
        args.splice(0..0, self.prefix_args);
        self.executable
    }
}

/// Launchers that pass program and environment separately (JSON-RPC, agents).
pub fn resolve_mise_program(
    binary: &Path,
    cwd: &Path,
    env: &mut Vec<(String, String)>,
    cancel: Option<&CancellationToken>,
) -> Option<MiseProgram> {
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
pub fn resolve_mise_shim(cmd: &Command, cancel: Option<&CancellationToken>) -> Option<(MiseProgram, Environment)> {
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
    let shims = crate::canonicalize(manager.shims()).ok()?;
    if crate::canonicalize(parent).ok()? != shims {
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

pub(super) fn apply(cmd: &mut Command, program: &MiseProgram, expanded: Environment) {
    let mut next = with_program(cmd, &program.executable);
    next.args(&program.prefix_args).args(cmd.get_args()).envs(expanded);
    *cmd = next;
}

fn mise_launch_target(
    binary: &Path,
    shims: &Path,
    pathext: Option<&str>,
    query: impl Fn(&[&str]) -> Option<String>,
) -> Option<(MiseProgram, Environment)> {
    let expanded: Environment = serde_json::from_str(&query(&["env", "--json"])?).ok()?;
    let value = |name: &str| expanded.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str());
    let path = value("PATH")?;
    if !exceeds_windows_cmd_limit(OsStr::new(path)) {
        return None;
    }
    let name = binary.file_stem()?.to_str()?;
    let output = query(&["which", "--", name])?;
    let target = Path::new(output.trim());
    if !target.is_absolute() {
        return None;
    }
    let native =
        |p: &Path| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe") || e.eq_ignore_ascii_case("com"));
    let is_cmd = |p: &Path| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd"));
    let target = if native(target) || is_cmd(target) {
        target.to_owned()
    } else {
        executable_names(target.file_name()?.to_str()?, true, value("PATHEXT").or(pathext))
            .into_iter()
            .filter(|name| !name.contains(['/', '\\']))
            .map(|name| target.with_file_name(name))
            .find(|p| (native(p) || is_cmd(p)) && p.is_file())
            .unwrap_or_else(|| target.with_added_extension("cmd"))
    };
    if !target.is_file() || crate::canonicalize(&target).ok()?.starts_with(shims) {
        return None;
    }
    let program = if native(&target) {
        MiseProgram { executable: target, prefix_args: Vec::new() }
    } else {
        npm_program(&target, shims, path)?
    };
    Some((program, expanded))
}

// npm's extensionless wrapper is a POSIX script. Its .cmd sibling would lose
// the oversized PATH again, so read the invocation and start Node directly.
fn npm_program(wrapper: &Path, shims: &Path, path: &str) -> Option<MiseProgram> {
    let mut text = String::new();
    std::fs::File::open(wrapper).ok()?.take(16 * 1024).read_to_string(&mut text).ok()?;
    let (entry, mut prefix_args) = npm_cmd_shim(&text)?;
    let dir = wrapper.parent()?;
    let entry = resolve_npm_entry(&dir.join(entry))?;
    if entry.starts_with(shims) {
        return None;
    }
    let executable = std::iter::once(dir.to_owned())
        .chain(std::env::split_paths(OsStr::new(path)))
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("node.exe"))
        .find(|p| p.is_file() && crate::canonicalize(p).is_ok_and(|p| !p.starts_with(shims)))?;
    prefix_args.push(entry.to_str()?.to_owned());
    Some(MiseProgram { executable, prefix_args })
}

fn resolve_npm_entry(entry: &Path) -> Option<PathBuf> {
    if entry.is_file() {
        return crate::canonicalize(entry).ok();
    }
    if entry.extension().is_none() {
        return ["js", "cjs", "mjs"].into_iter().find_map(|ext| {
            let candidate = entry.with_extension(ext);
            candidate.is_file().then(|| crate::canonicalize(candidate).ok()).flatten()
        });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_mise_path_runs_the_npm_entry_with_node() {
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::canonicalize(tmp.path()).unwrap();
        let shims = root.join("shims");
        let bin = root.join("node_modules/.bin");
        let entry = root.join("node_modules/vscode-langservers-extracted/bin/vscode-json-language-server");
        std::fs::create_dir(&shims).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        let node = root.join("node.exe");
        let script = bin.join("vscode-json-language-server");
        let shim = shims.join("vscode-json-language-server.exe");
        std::fs::write(&script, "#!/bin/sh\n").unwrap();
        std::fs::write(&entry, "#!/usr/bin/env node\n").unwrap();
        std::fs::write(&node, "").unwrap();
        let wrapper = script.with_extension("cmd");
        let launch = r#""%_prog%"  "%dp0%\..\vscode-langservers-extracted\bin\vscode-json-language-server" %*"#;
        std::fs::write(&wrapper, format!("endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & {launch}\r\n"))
            .unwrap();
        std::fs::write(shims.join("node.exe"), "").unwrap();
        let padding = "x".repeat(crate::process::CMD_ENV_LIMIT);
        let path = std::env::join_paths([shims.as_path(), &root, Path::new(&padding)]).unwrap();
        assert!(exceeds_windows_cmd_limit(&path));
        let (program, expanded) = mise_launch_target(&shim, &shims, None, |args| match args {
            ["env", "--json"] => {
                Some(serde_json::json!({"Path": path.to_str().unwrap(), "CUSTOM": "project"}).to_string())
            }
            ["which", "--", "vscode-json-language-server"] => Some(format!("{}\r\n", script.display())),
            _ => unreachable!(),
        })
        .unwrap();
        let mut cmd = Command::new(shim);
        cmd.arg("--stdio");
        apply(&mut cmd, &program, expanded);
        assert_eq!(cmd.get_program(), node);
        let entry = crate::canonicalize(&entry).unwrap();
        assert!(cmd.get_args().eq([entry.as_os_str(), OsStr::new("--stdio")]));
        assert!(cmd.get_envs().any(|(key, value)| key == "CUSTOM" && value == Some(OsStr::new("project"))));

        let adjacent = bin.join("node.exe");
        std::fs::write(&adjacent, "").unwrap();
        assert_eq!(npm_program(&wrapper, &shims, path.to_str().unwrap()).unwrap().executable, adjacent);
        std::fs::remove_file(entry).unwrap();
        assert!(npm_program(&wrapper, &shims, path.to_str().unwrap()).is_none());
    }

    #[test]
    fn oversized_mise_path_runs_a_fallback_npm_shim_with_node() {
        let tmp = tempfile::tempdir().unwrap();
        let root = crate::canonicalize(tmp.path()).unwrap();
        let shims = root.join("shims");
        let bin = root.join("node_modules/.bin");
        let entry = root.join("node_modules/.mise/pkg@1.0/node_modules/pkg/bin/cli.js");
        std::fs::create_dir(&shims).unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        let node = root.join("node.exe");
        let script = bin.join("cli");
        let shim = shims.join("cli.exe");
        std::fs::write(&script, "#!/bin/sh\n").unwrap();
        std::fs::write(&entry, "#!/usr/bin/env node\n").unwrap();
        std::fs::write(&node, "").unwrap();
        let wrapper = script.with_extension("cmd");
        let target = r"%~dp0\..\.mise\pkg@1.0\node_modules\pkg\bin\cli";
        let text = format!(
            concat!(
                "@SETLOCAL\r\n@SET NODE_PATH=%~dp0..;%~dp0..\\.mise\\node_modules\r\n",
                "@IF EXIST \"%~dp0\\node.exe\" (\r\n  \"%~dp0\\node.exe\" \"{0}\" %* ",
                "|| node \"{0}\" %*\r\n) ELSE (\r\n  node \"{0}\" %*\r\n)\r\n",
            ),
            target
        );
        std::fs::write(&wrapper, text).unwrap();
        std::fs::write(shims.join("node.exe"), "").unwrap();
        let padding = "x".repeat(crate::process::CMD_ENV_LIMIT);
        let path = std::env::join_paths([shims.as_path(), &root, Path::new(&padding)]).unwrap();
        assert!(exceeds_windows_cmd_limit(&path));
        let (program, _expanded) = mise_launch_target(&shim, &shims, None, |args| match args {
            ["env", "--json"] => {
                Some(serde_json::json!({"Path": path.to_str().unwrap(), "CUSTOM": "project"}).to_string())
            }
            ["which", "--", "cli"] => Some(format!("{}\r\n", script.display())),
            _ => unreachable!(),
        })
        .unwrap();
        assert_eq!(program.executable, node);
        let entry = crate::canonicalize(&entry).unwrap();
        assert_eq!(program.prefix_args, vec![entry.to_str().unwrap().to_owned()]);
    }

    #[test]
    fn parses_npm_node_invocations_only() {
        let parse = npm_cmd_shim;
        assert_eq!(
            parse(r#""%dp0%\node.exe" --no-warnings "%dp0%\node_modules\some tool\cli.js" %*"#),
            Some(("node_modules/some tool/cli.js".into(), vec!["--no-warnings".into()]))
        );
        assert_eq!(parse(r#""%_prog%" "%dp0%\..\pkg\bin\tool" %*"#), Some(("../pkg/bin/tool".into(), vec![])));
        assert_eq!(
            parse(concat!(
                r#""%~dp0\node.exe" "%~dp0\..\.mise\pkg@1.0\node_modules\pkg\bin\cli.js" %* "#,
                r#"|| node "%~dp0\..\.mise\pkg@1.0\node_modules\pkg\bin\cli.js" %*"#
            )),
            Some(("../.mise/pkg@1.0/node_modules/pkg/bin/cli.js".into(), vec![]))
        );
        assert_eq!(
            parse(concat!(
                "@IF EXIST \"%~dp0\\node.exe\" (\r\n",
                "  \"%~dp0\\node.exe\"  \"%~dp0\\..\\pkg\\bin\\tool\" %*\r\n",
                ") ELSE (\r\n",
                "  @SETLOCAL\r\n",
                "  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n",
                "  node  \"%~dp0\\..\\pkg\\bin\\tool\" %*\r\n",
                ")\r\n",
            )),
            Some(("../pkg/bin/tool".into(), vec![]))
        );
        assert_eq!(
            parse(r#"  @node --no-warnings "%~dp0..\pkg\bin\cli.cjs" %*"#),
            Some(("../pkg/bin/cli.cjs".into(), vec!["--no-warnings".into()]))
        );
        assert_eq!(parse(r#""python" "%dp0%\script.py" %*"#), None);
        assert_eq!(parse(r#""%_prog%" "%dp0%\cli.js" extra %*"#), None);
        assert_eq!(parse(r#""%_prog%" "%dp0%\%file%" %*"#), None);
        assert_eq!(parse(r#""%_prog%" "%dp0%\cli.js" & echo %*"#), None);
        assert_eq!(parse(r#"setup.exe & node "%~dp0\cli.js" %*"#), None);
        assert_eq!(parse(r#"other.exe || node "%~dp0\cli.js" %*"#), None);
        assert_eq!(parse(r#""%~dp0\node.exe" "%~dp0\a.js" %* || node "%~dp0\b.js" %*"#), None);
        assert_eq!(parse(r#""C:\other\node.exe" "%dp0%\cli.js" %*"#), None);
    }

    #[test]
    fn mise_uses_native_executables_and_skips_unsupported_wrappers() {
        let tmp = tempfile::tempdir().unwrap();
        let shims = tmp.path().join("shims");
        let bin = tmp.path().join("node_modules/.bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir(&shims).unwrap();
        let shims = crate::canonicalize(shims).unwrap();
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
            .map(|(p, _)| {
                assert!(p.prefix_args.is_empty());
                p.executable
            })
        };
        assert_eq!(resolve(&script, ".PS1;.EXE;.CMD"), None);
        write(&bin.join("prettier.cmd"));
        write(&bin.join("prettier.exe"));
        write(&bin.join("prettier.bat"));
        assert_eq!(resolve(&script, ".PS1;.CMD;.EXE"), None);
        assert_eq!(resolve(&bin.join("prettier.exe"), ".CMD"), Some(bin.join("prettier.exe")));
        write(&bin.join("prettier.COM"));
        assert_eq!(resolve(&bin.join("prettier.COM"), ".CMD"), Some(bin.join("prettier.COM")));
        assert_eq!(resolve(&script, ".EXE;.CMD"), Some(bin.join("prettier.exe")));
        assert_eq!(resolve(&script, ".BAT;.CMD"), None);
        assert_eq!(resolve(&bin.join("prettier.cmd"), ".EXE;.CMD"), None);
        assert_eq!(resolve(&shim.with_extension(""), ".EXE"), None);
        assert_eq!(resolve(Path::new("prettier.cmd"), ".CMD"), None);
    }

    #[test]
    fn formatter_keeps_arguments_working_directory_and_environment() {
        let tmp = tempfile::tempdir().unwrap();
        let mut cmd = Command::new("prettier.exe");
        cmd.current_dir(tmp.path()).args(["--stdin-filepath", "a b.json"]).env("KEEP", "yes").env_remove("REMOVE");
        let target = tmp.path().join("node.exe");
        let program = MiseProgram { executable: target.clone(), prefix_args: vec!["prettier.cjs".into()] };
        apply(&mut cmd, &program, BTreeMap::from([("PATH".into(), "expanded".into())]));
        assert_eq!(cmd.get_program(), target);
        assert_eq!(cmd.get_current_dir(), Some(tmp.path()));
        assert!(cmd.get_args().eq(["prettier.cjs", "--stdin-filepath", "a b.json"]));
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
        std::fs::write(&target, r#""%dp0%\node.exe" "%dp0%\prettier.cjs" %*"#).unwrap();
        let entry = bin.join("prettier.cjs");
        std::fs::write(&entry, "").unwrap();
        let node = bin.join("node.exe");
        std::fs::write(&node, "").unwrap();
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
        let mut args = vec!["--stdin-filepath".into(), "a b.json".into()];
        assert_eq!(program.prepend_to(&mut args), node);
        assert_eq!(args[0], crate::canonicalize(&entry).unwrap().to_str().unwrap());
        assert_eq!(args[1..], ["--stdin-filepath", "a b.json"]);
        assert!(exceeds_windows_cmd_limit(OsStr::new(&expanded["PATH"])));
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(resolve_mise_shim(&cmd, Some(&cancelled)).is_none());
        std::fs::remove_file(node).unwrap();
        assert!(resolve_mise_shim(&cmd, None).is_none());
        std::fs::remove_file(target).unwrap();
        assert!(resolve_mise_shim(&cmd, None).is_none());
    }

    #[test]
    fn short_paths_and_unrecognized_batch_files_keep_the_shim() {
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
        assert!(
            mise_launch_target(&shim, &shims, None, |args| match args {
                ["env", "--json"] => Some(serde_json::json!({"PATH": path, "CUSTOM": "project"}).to_string()),
                ["which", "--", "json-server"] => Some(format!("{}\n", script.display())),
                _ => panic!("unexpected mise arguments"),
            })
            .is_none()
        );

        #[cfg(windows)]
        {
            let mut command = std::process::Command::new(target);
            let output = crate::process::prepare(command.env("PATH", path)).output().unwrap();
            assert!(output.status.success());
            let stdout = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
            assert!(stdout.lines().any(|line| line == r"path=c:\tool;c:\other"), "{stdout}");
        }
    }
}
