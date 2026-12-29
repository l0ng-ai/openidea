//! Python imports see the same content/source roots as the IDE.
use ide_core::{IdeError, IdeResult};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub fn extend(env: &mut BTreeMap<String, String>, roots: &[PathBuf], inherit: bool) -> IdeResult<()> {
    if roots.is_empty() {
        return Ok(());
    }
    let inherited = if inherit { crate::system_env().remove("PYTHONPATH") } else { None };
    let existing = env.get("PYTHONPATH").or(inherited.as_ref());
    let mut paths = Vec::new();
    for root in roots {
        if !paths.contains(root) {
            paths.push(root.clone());
        }
    }
    if let Some(existing) = existing {
        for path in std::env::split_paths(existing) {
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
    let joined =
        std::env::join_paths(paths).map_err(|e| IdeError::invalid(format!("invalid Python import path: {e}")))?;
    env.insert("PYTHONPATH".into(), joined.to_string_lossy().into_owned());
    Ok(())
}

/// What `conda activate <prefix>` sets for a launch of that environment's Python:
/// `CONDA_PREFIX`, `CONDA_DEFAULT_ENV` and the environment's folders in front of PATH (on
/// Windows they hold the DLLs its packages load). The `CONDA_*` values replace inherited ones
/// (an IDE started with `base` active) unless `user_set` says the launch's own configuration
/// set them; PATH keeps its entries after the environment's.
///
/// The environment's `etc/conda/activate.d` scripts (`*.sh` on Unix, `*.bat` on Windows, run
/// in file-name order against that environment) contribute the variables they add or change.
/// A script never overrides a variable the configuration set (`user_set`), nor
/// `CONDA_PREFIX`/`CONDA_DEFAULT_ENV`; a PATH change by a script applies unless `user_set`
/// protects PATH. Running the scripts is best effort: a missing folder, a failing script or
/// one that outlives [`ACTIVATE_D_TIMEOUT`] is left out instead of failing the activation.
/// It spawns a bounded helper process and blocks while the scripts run, so an async command
/// handler should call it inside `spawn_blocking` when it must not hold a worker that long.
pub fn activate_conda(
    env: &mut BTreeMap<String, String>,
    prefix: &Path,
    inherit: bool,
    user_set: impl Fn(&str) -> bool,
) -> IdeResult<()> {
    let text = prefix.to_string_lossy().into_owned();
    let name = conda_env_name(prefix);
    for (key, value) in [("CONDA_PREFIX", text), ("CONDA_DEFAULT_ENV", name)] {
        if !user_set(key) {
            env.insert(key.into(), value);
        }
    }
    // Windows spells it `Path`; keys are case-insensitive there.
    let is_path = |k: &str| if cfg!(windows) { k.eq_ignore_ascii_case("PATH") } else { k == "PATH" };
    let key = env.keys().find(|k| is_path(k)).cloned();
    let inherited = if inherit && key.is_none() {
        crate::system_env().into_iter().find(|(k, _)| is_path(k)).map(|(_, v)| v)
    } else {
        None
    };
    let existing = key.as_ref().and_then(|k| env.get(k)).or(inherited.as_ref());
    let mut paths = conda_dirs(prefix, cfg!(windows));
    for path in existing.into_iter().flat_map(std::env::split_paths) {
        if !paths.contains(&path) {
            paths.push(path);
        }
    }
    let joined = std::env::join_paths(paths).map_err(|e| IdeError::invalid(format!("invalid PATH: {e}")))?;
    env.insert(key.unwrap_or_else(|| "PATH".into()), joined.to_string_lossy().into_owned());
    merge_activate_d(env, prefix, inherit, &user_set);
    Ok(())
}

/// How long the `activate.d` scripts may run before the harness is killed.
const ACTIVATE_D_TIMEOUT: Duration = Duration::from_secs(10);

/// Runs the environment's `activate.d` scripts against the built environment and merges the
/// variables they added or changed into `env`.
fn merge_activate_d(
    env: &mut BTreeMap<String, String>,
    prefix: &Path,
    inherit: bool,
    user_set: &impl Fn(&str) -> bool,
) {
    let scripts = activate_scripts(prefix);
    if scripts.is_empty() {
        return;
    }
    let Some((before, after)) = run_scripts(&scripts, env, inherit) else {
        return;
    };
    for (key, value) in script_env_delta(&before, &after) {
        if is_conda_built_key(&key) {
            continue;
        }
        let target = match env.keys().find(|k| same_env_key(k, &key)).cloned() {
            Some(existing) if user_set(&existing) || user_set(&key) => continue,
            Some(existing) => existing,
            None if user_set(&key) => continue,
            None => key,
        };
        env.insert(target, value);
    }
}

/// The `activate.d` scripts of the environment at `prefix`: `.sh` on Unix, `.bat` on Windows,
/// sorted by file name as `conda activate` runs them.
fn activate_scripts(prefix: &Path) -> Vec<PathBuf> {
    let dir = prefix.join("etc").join("conda").join("activate.d");
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut scripts: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && has_script_extension(path))
        .collect();
    scripts.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    scripts
}

fn has_script_extension(path: &Path) -> bool {
    let extension = path.extension().and_then(|ext| ext.to_str()).unwrap_or_default();
    if cfg!(windows) { extension.eq_ignore_ascii_case("bat") } else { extension == "sh" }
}

/// The keys whose value changed between the shell's before and after snapshots, plus the ones
/// the scripts added.
fn script_env_delta(before: &BTreeMap<String, String>, after: &BTreeMap<String, String>) -> Vec<(String, String)> {
    let mut delta = Vec::new();
    for (key, value) in after {
        if is_script_bookkeeping_key(key) {
            continue;
        }
        let previous = if cfg!(windows) {
            before.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, value)| value)
        } else {
            before.get(key)
        };
        if previous != Some(value) {
            delta.push((key.clone(), value.clone()));
        }
    }
    delta
}

/// Variables the harness shell or `cmd.exe` maintains itself, never settings of a script.
fn is_script_bookkeeping_key(key: &str) -> bool {
    const CONDA_BOOKKEEPING: &[&str] = &["CONDA_SHLVL", "CONDA_EXE", "_CE_CONDA", "_CE_M", "CONDA_PYTHON_EXE"];
    if key.is_empty() || key.starts_with('=') || CONDA_BOOKKEEPING.iter().any(|name| name.eq_ignore_ascii_case(key)) {
        return true;
    }
    if cfg!(windows) {
        ["ERRORLEVEL", "CMDEXTVERSION", "RANDOM", "CD", "DATE", "TIME"]
            .iter()
            .any(|name| key.eq_ignore_ascii_case(name))
    } else {
        ["_", "SHLVL", "PWD", "OLDPWD"].contains(&key)
    }
}

fn is_conda_built_key(key: &str) -> bool {
    same_env_key(key, "CONDA_PREFIX") || same_env_key(key, "CONDA_DEFAULT_ENV")
}

fn same_env_key(a: &str, b: &str) -> bool {
    if cfg!(windows) { a.eq_ignore_ascii_case(b) } else { a == b }
}

/// Spawns the harness with a bounded lifetime and returns its stdout; `None` when it did not
/// start, failed to be waited for or outlived [`ACTIVATE_D_TIMEOUT`].
fn run_with_timeout(cmd: &mut Command) -> Option<Vec<u8>> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(ide_core::process::CREATE_NO_WINDOW);
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.read_to_end(&mut bytes);
        let _ = tx.send(bytes);
    });
    let deadline = Instant::now() + ACTIVATE_D_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    rx.recv_timeout(Duration::from_secs(1)).ok()
}

#[cfg(unix)]
fn run_scripts(
    scripts: &[PathBuf],
    env: &BTreeMap<String, String>,
    inherit: bool,
) -> Option<(BTreeMap<String, String>, BTreeMap<String, String>)> {
    const BOUNDARY: &str = "__OPENIDEA_ACTIVATE_D_BOUNDARY__";
    let harness = format!(
        r#"__openidea_env="$1"; shift
__openidea_seen=
__openidea_dump() {{
  [ -n "$__openidea_seen" ] && return 0
  __openidea_seen=1
  printf '%s\000' '{BOUNDARY}'
  "$__openidea_env" -0
}}
"$__openidea_env" -0
trap '__openidea_dump' 0
for __openidea_file in "$@"; do
  . "$__openidea_file" >/dev/null 2>&1 || true
done
__openidea_dump
"#
    );
    let env_tool = posix_env_tool()?;
    let mut cmd = Command::new(posix_shell());
    cmd.arg("-c").arg(harness).arg("openidea-activate-d").arg(&env_tool).args(scripts);
    if !inherit {
        cmd.env_clear();
    }
    cmd.envs(env);
    let bytes = run_with_timeout(&mut cmd)?;
    parse_nul_snapshots(&bytes, BOUNDARY.as_bytes())
}

#[cfg(unix)]
fn posix_shell() -> PathBuf {
    for candidate in ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return path;
        }
    }
    host_path_tool("bash").unwrap_or_else(|| PathBuf::from("/bin/sh"))
}

#[cfg(unix)]
fn posix_env_tool() -> Option<PathBuf> {
    for candidate in ["/usr/bin/env", "/bin/env"] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    host_path_tool("env")
}

#[cfg(unix)]
fn host_path_tool(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|dir| dir.join(name)).find(|tool| tool.is_file())
}

#[cfg(unix)]
fn parse_nul_snapshots(bytes: &[u8], boundary: &[u8]) -> Option<(BTreeMap<String, String>, BTreeMap<String, String>)> {
    let mut before = BTreeMap::new();
    let mut after = BTreeMap::new();
    let mut seen_boundary = false;
    for token in bytes.split(|byte| *byte == 0) {
        if token.is_empty() {
            continue;
        }
        if token == boundary {
            seen_boundary = true;
            continue;
        }
        let token = String::from_utf8_lossy(token);
        let Some((key, value)) = token.split_once('=') else {
            continue;
        };
        if key.is_empty() {
            continue;
        }
        let map = if seen_boundary { &mut after } else { &mut before };
        map.insert(key.to_owned(), value.to_owned());
    }
    seen_boundary.then_some((before, after))
}

#[cfg(windows)]
fn run_scripts(
    scripts: &[PathBuf],
    env: &BTreeMap<String, String>,
    inherit: bool,
) -> Option<(BTreeMap<String, String>, BTreeMap<String, String>)> {
    const BOUNDARY: &str = "__OPENIDEA_ACTIVATE_D_BOUNDARY__";
    // `echo BOUNDARY&` without a space before `&`: a trailing space would be echoed too.
    let mut line = format!("set & echo {BOUNDARY}");
    for script in scripts {
        let script = script.display();
        line.push_str(&format!("& call \"{script}\" >nul 2>nul"));
    }
    line.push_str(" & set");
    let comspec = std::env::var_os("COMSPEC").filter(|value| !value.is_empty()).unwrap_or_else(|| "cmd.exe".into());
    let mut cmd = Command::new(comspec);
    cmd.raw_arg("/D").raw_arg("/U").raw_arg("/S").raw_arg("/C").raw_arg(format!("\"{line}\""));
    if !inherit {
        cmd.env_clear();
        // Without SystemRoot, cmd can run builtins but silently skip CALLs to batch files.
        // Supply it only to the harness, before the caller's overrides and the first snapshot.
        if let Some(root) = std::env::var_os("SystemRoot") {
            cmd.env("SystemRoot", root);
        }
    }
    cmd.envs(env);
    let bytes = run_with_timeout(&mut cmd)?;
    let text = decode_utf16(&bytes);
    parse_set_snapshots(&text, BOUNDARY)
}

/// Decodes `cmd /U` output (UTF-16LE, possibly with a BOM) from the snapshot harness.
#[cfg(windows)]
fn decode_utf16(bytes: &[u8]) -> String {
    let (pairs, _) = bytes.as_chunks::<2>();
    let units: Vec<u16> = pairs.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
    String::from_utf16_lossy(&units).trim_start_matches('\u{feff}').to_owned()
}

#[cfg(windows)]
fn parse_set_snapshots(text: &str, boundary: &str) -> Option<(BTreeMap<String, String>, BTreeMap<String, String>)> {
    let mut before = BTreeMap::new();
    let mut after = BTreeMap::new();
    let mut seen_boundary = false;
    for line in text.lines() {
        let line = line.trim_start_matches('\u{feff}');
        if line.trim_end() == boundary {
            seen_boundary = true;
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.is_empty() {
            continue;
        }
        let map = if seen_boundary { &mut after } else { &mut before };
        map.insert(key.to_owned(), value.to_owned());
    }
    seen_boundary.then_some((before, after))
}

/// The name conda gives the environment at `prefix`: `base` for the installation itself (it
/// holds `condabin/`), the name of an environment in an `envs/` folder, else its full path.
pub fn conda_env_name(prefix: &Path) -> String {
    if prefix.join("condabin").is_dir() {
        "base".to_owned()
    } else if prefix.parent().is_some_and(|p| p.file_name().is_some_and(|n| n == "envs")) {
        prefix.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    } else {
        prefix.to_string_lossy().into_owned()
    }
}

/// The folders `conda activate` puts on PATH for the environment at `prefix`.
pub fn conda_dirs(prefix: &Path, windows: bool) -> Vec<PathBuf> {
    if !windows {
        return vec![prefix.join("bin")];
    }
    let library = prefix.join("Library");
    vec![
        prefix.to_path_buf(),
        library.join("mingw-w64").join("bin"),
        library.join("usr").join("bin"),
        library.join("bin"),
        prefix.join("Scripts"),
        prefix.join("bin"),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_configured_paths_without_duplicates_or_system_leaks() {
        let root = std::env::temp_dir().join("python project");
        let other = root.join("vendor");
        let value = std::env::join_paths([&other, &root]).unwrap().to_string_lossy().into_owned();
        let mut env = BTreeMap::from([("PYTHONPATH".into(), value)]);
        extend(&mut env, std::slice::from_ref(&root), false).unwrap();
        assert_eq!(std::env::split_paths(&env["PYTHONPATH"]).collect::<Vec<_>>(), [root, other]);
    }

    #[test]
    fn conda_activation_puts_the_environments_folders_first_and_keeps_set_values() {
        let prefix = std::env::temp_dir().join("miniforge3").join("envs").join("ds");
        assert_eq!(conda_dirs(&prefix, false), [prefix.join("bin")]);
        assert_eq!(
            conda_dirs(&prefix, true),
            ["", "Library/mingw-w64/bin", "Library/usr/bin", "Library/bin", "Scripts", "bin"]
                .map(|dir| prefix.join(dir))
        );

        let other = std::env::temp_dir().join("tools");
        // An env file brought the IDE's own `base` activation; the configuration set its env name.
        let mut env = BTreeMap::from([
            ("PATH".to_owned(), std::env::join_paths([&other]).unwrap().to_string_lossy().into_owned()),
            ("CONDA_PREFIX".to_owned(), "/opt/miniforge3".to_owned()),
            ("CONDA_DEFAULT_ENV".to_owned(), "mine".to_owned()),
        ]);
        activate_conda(&mut env, &prefix, false, |k| k == "CONDA_DEFAULT_ENV").unwrap();
        let path: Vec<_> = std::env::split_paths(&env["PATH"]).collect();
        assert_eq!(path.first(), conda_dirs(&prefix, cfg!(windows)).first());
        assert_eq!(path.last(), Some(&other));
        assert_eq!(env["CONDA_PREFIX"], prefix.to_string_lossy());
        assert_eq!(env["CONDA_DEFAULT_ENV"], "mine");
        // Not inheriting and nothing set: PATH holds only the environment's folders.
        let mut env = BTreeMap::new();
        activate_conda(&mut env, &prefix, false, |_| false).unwrap();
        assert_eq!(std::env::split_paths(&env["PATH"]).collect::<Vec<_>>(), conda_dirs(&prefix, cfg!(windows)));
        assert_eq!(env["CONDA_DEFAULT_ENV"], "ds");
        // A `--prefix` environment outside `envs/` is named by its path, as conda does.
        let elsewhere = std::env::temp_dir().join("work").join(".conda");
        let mut env = BTreeMap::new();
        activate_conda(&mut env, &elsewhere, false, |_| false).unwrap();
        assert_eq!(env["CONDA_DEFAULT_ENV"], elsewhere.to_string_lossy());
    }

    #[test]
    fn conda_activation_ignores_activate_d_without_matching_scripts() {
        let temp = tempfile::tempdir().unwrap();
        let empty = temp.path().join("empty");
        std::fs::create_dir_all(empty.join("etc").join("conda").join("activate.d")).unwrap();
        let mut env = BTreeMap::new();
        activate_conda(&mut env, &empty, false, |_| false).unwrap();
        assert_eq!(env["CONDA_PREFIX"], empty.to_string_lossy());
        assert_eq!(env.keys().filter(|key| key.starts_with("OPENIDEA_TEST")).count(), 0);

        // The other platform's scripts are not run here.
        let foreign = temp.path().join("foreign");
        let dir = foreign.join("etc").join("conda").join("activate.d");
        std::fs::create_dir_all(&dir).unwrap();
        if cfg!(windows) {
            std::fs::write(dir.join("10-ignored.sh"), "export OPENIDEA_TEST_FOREIGN=1\n").unwrap();
        } else {
            std::fs::write(dir.join("10-ignored.bat"), "@set OPENIDEA_TEST_FOREIGN=1\r\n").unwrap();
        }
        let mut env = BTreeMap::new();
        activate_conda(&mut env, &foreign, false, |_| false).unwrap();
        assert!(!env.contains_key("OPENIDEA_TEST_FOREIGN"));
    }

    #[cfg(windows)]
    #[test]
    fn conda_activation_runs_activate_d_scripts_in_order() {
        let temp = tempfile::tempdir().unwrap();
        let prefix = temp.path().join("envs").join("ds");
        let dir = prefix.join("etc").join("conda").join("activate.d");
        std::fs::create_dir_all(&dir).unwrap();
        let write = |name: &str, body: &str| std::fs::write(dir.join(name), body).unwrap();
        write("10-test.bat", "@set OPENIDEA_TEST_ACTIVATE_D=from-script\r\n");
        write("20-second.bat", "@set OPENIDEA_TEST_SECOND=second-%OPENIDEA_TEST_ACTIVATE_D%\r\n");
        write("30-user.bat", "@set OPENIDEA_TEST_USER=from-script\r\n");
        write("40-path.bat", "@set \"PATH=%CONDA_PREFIX%\\custom;%PATH%\"\r\n");
        write("50-fail.bat", "@exit /b 1\r\n");
        write("60-after-fail.bat", "@set OPENIDEA_TEST_AFTER_FAIL=after\r\n");

        let mut env = BTreeMap::from([("OPENIDEA_TEST_USER".to_owned(), "from-user".to_owned())]);
        activate_conda(&mut env, &prefix, false, |key| key == "OPENIDEA_TEST_USER").unwrap();
        assert_eq!(env["OPENIDEA_TEST_ACTIVATE_D"], "from-script");
        assert_eq!(env["OPENIDEA_TEST_SECOND"], "second-from-script");
        assert_eq!(env["OPENIDEA_TEST_AFTER_FAIL"], "after");
        assert_eq!(env["OPENIDEA_TEST_USER"], "from-user");
        assert!(!env.keys().any(|key| key.eq_ignore_ascii_case("SystemRoot")));
        assert_eq!(env["CONDA_PREFIX"], prefix.to_string_lossy());
        assert_eq!(env["CONDA_DEFAULT_ENV"], "ds");
        let path_key = env.keys().find(|key| key.eq_ignore_ascii_case("PATH")).unwrap();
        let path: Vec<_> = std::env::split_paths(&env[path_key]).collect();
        let expected = [prefix.join("custom")].into_iter().chain(conda_dirs(&prefix, true)).collect::<Vec<_>>();
        assert_eq!(path, expected);
    }

    #[cfg(windows)]
    #[test]
    fn conda_activation_keeps_user_path_and_conda_values_over_activate_d() {
        let temp = tempfile::tempdir().unwrap();
        let prefix = temp.path().join("envs").join("ds");
        let dir = prefix.join("etc").join("conda").join("activate.d");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("10-override.bat"),
            "@set PATH=C:\\wrong\r\n@set CONDA_PREFIX=C:\\wrong\r\n@set CONDA_DEFAULT_ENV=wrong\r\n@set OPENIDEA_TEST_USER=from-script\r\n",
        )
        .unwrap();
        let custom = temp.path().join("tools");
        let user_path = std::env::join_paths([&custom]).unwrap().to_string_lossy().into_owned();
        let mut env =
            BTreeMap::from([("Path".to_owned(), user_path), ("OPENIDEA_TEST_USER".to_owned(), "from-user".to_owned())]);
        activate_conda(&mut env, &prefix, false, |key| key.eq_ignore_ascii_case("PATH") || key == "OPENIDEA_TEST_USER")
            .unwrap();
        assert_eq!(env["CONDA_PREFIX"], prefix.to_string_lossy());
        assert_eq!(env["CONDA_DEFAULT_ENV"], "ds");
        assert_eq!(env["OPENIDEA_TEST_USER"], "from-user");
        let path: Vec<_> = std::env::split_paths(&env["Path"]).collect();
        let expected = conda_dirs(&prefix, true).into_iter().chain([custom]).collect::<Vec<_>>();
        assert_eq!(path, expected);
    }

    #[cfg(unix)]
    #[test]
    fn conda_activation_runs_activate_d_scripts_in_order() {
        let temp = tempfile::tempdir().unwrap();
        let prefix = temp.path().join("envs").join("ds");
        let dir = prefix.join("etc").join("conda").join("activate.d");
        std::fs::create_dir_all(&dir).unwrap();
        let write = |name: &str, body: &str| std::fs::write(dir.join(name), body).unwrap();
        write("10-test.sh", "export OPENIDEA_TEST_ACTIVATE_D=from-script\n");
        write("20-second.sh", "export OPENIDEA_TEST_SECOND=\"second-$OPENIDEA_TEST_ACTIVATE_D\"\n");
        write("30-user.sh", "export OPENIDEA_TEST_USER=from-script\n");
        write("40-path.sh", "export PATH=\"$CONDA_PREFIX/custom:$PATH\"\n");
        write("50-fail.sh", "false\n");
        write("60-after-fail.sh", "export OPENIDEA_TEST_AFTER_FAIL=after\n");

        let mut env = BTreeMap::from([("OPENIDEA_TEST_USER".to_owned(), "from-user".to_owned())]);
        activate_conda(&mut env, &prefix, false, |key| key == "OPENIDEA_TEST_USER").unwrap();
        assert_eq!(env["OPENIDEA_TEST_ACTIVATE_D"], "from-script");
        assert_eq!(env["OPENIDEA_TEST_SECOND"], "second-from-script");
        assert_eq!(env["OPENIDEA_TEST_AFTER_FAIL"], "after");
        assert_eq!(env["OPENIDEA_TEST_USER"], "from-user");
        assert_eq!(env["CONDA_PREFIX"], prefix.to_string_lossy());
        assert_eq!(env["CONDA_DEFAULT_ENV"], "ds");
        let path: Vec<_> = std::env::split_paths(&env["PATH"]).collect();
        let expected = [prefix.join("custom")].into_iter().chain(conda_dirs(&prefix, false)).collect::<Vec<_>>();
        assert_eq!(path, expected);
    }

    #[cfg(unix)]
    #[test]
    fn conda_activation_keeps_user_path_and_conda_values_over_activate_d() {
        let temp = tempfile::tempdir().unwrap();
        let prefix = temp.path().join("envs").join("ds");
        let dir = prefix.join("etc").join("conda").join("activate.d");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("10-override.sh"),
            "export PATH=/wrong\nexport CONDA_PREFIX=/wrong\nexport CONDA_DEFAULT_ENV=wrong\nexport OPENIDEA_TEST_USER=from-script\n",
        )
        .unwrap();
        let custom = temp.path().join("tools");
        let user_path = std::env::join_paths([&custom]).unwrap().to_string_lossy().into_owned();
        let mut env =
            BTreeMap::from([("PATH".to_owned(), user_path), ("OPENIDEA_TEST_USER".to_owned(), "from-user".to_owned())]);
        activate_conda(&mut env, &prefix, false, |key| key == "PATH" || key == "OPENIDEA_TEST_USER").unwrap();
        assert_eq!(env["CONDA_PREFIX"], prefix.to_string_lossy());
        assert_eq!(env["CONDA_DEFAULT_ENV"], "ds");
        assert_eq!(env["OPENIDEA_TEST_USER"], "from-user");
        let path: Vec<_> = std::env::split_paths(&env["PATH"]).collect();
        let expected = conda_dirs(&prefix, false).into_iter().chain([custom]).collect::<Vec<_>>();
        assert_eq!(path, expected);
    }
}
