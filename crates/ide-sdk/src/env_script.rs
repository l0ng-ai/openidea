//! A toolchain's environment file (Settings › Toolchains › Environment file): a script run
//! before the toolchain's tools, whose variables CMake configure, the build and the programs it
//! runs then get. `sh` sources a script elsewhere; on Windows `cmd` calls a batch file, as for
//! Visual Studio's `vcvarsall.bat`.

use crate::msvc;
use ide_core::error::ErrorKind;
use ide_core::settings::Toolchain;
use ide_core::{IdeError, IdeResult};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

type Captured = Arc<BTreeMap<String, String>>;
/// The script and when it last changed.
type Key = (PathBuf, Option<SystemTime>);

fn cache() -> &'static Mutex<HashMap<Key, Captured>> {
    static CACHE: OnceLock<Mutex<HashMap<Key, Captured>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// `env` (a configuration's own variables, which win) over what `toolchain`'s environment file
/// sets. No file: `env` as it is.
pub fn apply_toolchain(env: &mut BTreeMap<String, String>, toolchain: &Toolchain) -> IdeResult<()> {
    let file = toolchain.environment_file.trim();
    if file.is_empty() {
        return Ok(());
    }
    let path = match file.strip_prefix("~/").or_else(|| file.strip_prefix("~\\")) {
        Some(rest) => dirs::home_dir().map_or_else(|| PathBuf::from(file), |home| home.join(rest)),
        None => PathBuf::from(file),
    };
    msvc::merge(env, &*environment(&path)?);
    Ok(())
}

/// What `script` adds or changes, run once until the script changes (a failure is not remembered).
fn environment(script: &Path) -> IdeResult<Captured> {
    if !script.is_file() {
        return Err(IdeError::not_found(format!(
            "The toolchain's environment file {} does not exist",
            script.display()
        )));
    }
    let key = (script.to_path_buf(), std::fs::metadata(script).and_then(|m| m.modified()).ok());
    // Held while the script runs, so configurations launched together run it once.
    let mut cache = cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(found) = cache.get(&key) {
        return Ok(found.clone());
    }
    let (success, stdout, stderr) = run(script)?;
    if !success {
        let detail = msvc::decode(&stderr);
        let detail = detail.trim();
        let mut message = format!("The toolchain's environment file {} failed", script.display());
        if !detail.is_empty() {
            message.push_str(":\n");
            message.push_str(detail);
        }
        return Err(IdeError::new(ErrorKind::Unavailable, message));
    }
    let captured = Arc::new(changed(&stdout).ok_or_else(|| {
        IdeError::new(ErrorKind::Unavailable, format!("Could not read the environment {} sets", script.display()))
    })?);
    cache.insert(key, captured.clone());
    Ok(captured)
}

/// Sources `script` between two dumps of the environment, separated by [`msvc::MARKER`]; the
/// script's own output goes to stderr.
#[cfg(not(windows))]
fn run(script: &Path) -> IdeResult<(bool, Vec<u8>, Vec<u8>)> {
    use std::process::{Command, Stdio};
    let dump = format!("env -0 && printf '%s\\0' {marker} && . \"$1\" 1>&2 && env -0", marker = msvc::MARKER);
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", &dump, "sh"]).arg(script);
    // The changes are kept: the Auto mode's proxy, which ends with the IDE, must not be in them.
    let output = ide_core::process::prepare_with(&mut cmd, ide_core::proxy_settings::PROXY_ENV)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()?;
    Ok((output.status.success(), output.stdout, output.stderr))
}

#[cfg(windows)]
fn run(script: &Path) -> IdeResult<(bool, Vec<u8>, Vec<u8>)> {
    let path = script.to_string_lossy();
    if path.contains(['"', '%', '\r', '\n']) {
        return Err(IdeError::invalid(format!("Unsupported environment file path: {path}")));
    }
    msvc::run(&format!("\"set && echo {}&& call \"{path}\" 1>&2 && set\"", msvc::MARKER), None)
}

/// The variables that differ after the marker. Unix dumps are NUL-separated; `cmd`'s `set` lines.
fn changed(stdout: &[u8]) -> Option<BTreeMap<String, String>> {
    let text = if cfg!(windows) { msvc::decode(stdout) } else { String::from_utf8_lossy(stdout).into_owned() };
    let mut parts = text.splitn(2, msvc::MARKER);
    let (before, after) = (parts.next()?, parts.next()?);
    let parse = |dump: &str| -> BTreeMap<String, String> {
        if cfg!(windows) {
            msvc::parse_set(dump)
        } else {
            dump.split('\0')
                .filter_map(|entry| entry.trim_start_matches('\n').split_once('='))
                .filter(|(name, _)| !name.is_empty() && !name.contains(char::is_whitespace))
                .map(|(name, value)| (name.to_owned(), value.to_owned()))
                .collect()
        }
    };
    let before = parse(before);
    // Variables the dumping shell itself sets, not the script.
    const SHELL: [&str; 4] = ["_", "SHLVL", "PWD", "OLDPWD"];
    let same = |name: &str, value: &String| {
        if cfg!(windows) {
            before.iter().any(|(k, v)| k.eq_ignore_ascii_case(name) && v == value)
        } else {
            before.get(name) == Some(value)
        }
    };
    Some(parse(after).into_iter().filter(|(k, v)| !SHELL.contains(&k.as_str()) && !same(k, v)).collect())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn toolchain(file: &Path) -> Toolchain {
        Toolchain { environment_file: file.to_string_lossy().into_owned(), ..Default::default() }
    }

    /// The changes are cached for as long as the file stays the same.
    #[cfg(not(windows))]
    #[test]
    fn a_script_does_not_see_the_auto_modes_proxy() {
        thread_local! {
            static FORWARDER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        }
        ide_core::process::set_auto_proxy(|| FORWARDER.get().then(|| "http://127.0.0.1:43210".to_owned()));
        FORWARDER.set(true);
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("env.sh");
        std::fs::write(&script, "export OPENIDEA_ENV_FILE_PROXY=\"${https_proxy:-none}\"\n").unwrap();
        let mut env = BTreeMap::new();
        apply_toolchain(&mut env, &toolchain(&script)).unwrap();
        assert_ne!(env["OPENIDEA_ENV_FILE_PROXY"], "http://127.0.0.1:43210");
    }

    #[test]
    fn a_sourced_script_adds_its_variables_and_the_configuration_wins() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("env.sh");
        std::fs::write(
            &script,
            "echo setting up\nexport OPENIDEA_ENV_FILE_TEST='a b=c'\nexport OPENIDEA_ENV_FILE_KEEP=script\n\
             export PATH=\"/opt/openidea-test/bin:$PATH\"\n",
        )
        .unwrap();
        let mut env = BTreeMap::from([("OPENIDEA_ENV_FILE_KEEP".to_owned(), "config".to_owned())]);
        apply_toolchain(&mut env, &toolchain(&script)).unwrap();
        assert_eq!(env["OPENIDEA_ENV_FILE_TEST"], "a b=c");
        assert_eq!(env["OPENIDEA_ENV_FILE_KEEP"], "config");
        assert!(env["PATH"].starts_with("/opt/openidea-test/bin:"));
        assert!(!env.contains_key("SHLVL") && !env.contains_key("_"));
        // Unchanged variables of the IDE's own environment are not copied.
        assert!(!env.contains_key("HOME"));
    }

    #[test]
    fn an_edited_script_is_run_again() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("env.sh");
        std::fs::write(&script, "export OPENIDEA_ENV_FILE_EDIT=one\n").unwrap();
        let mut first = BTreeMap::new();
        apply_toolchain(&mut first, &toolchain(&script)).unwrap();
        std::fs::write(&script, "export OPENIDEA_ENV_FILE_EDIT=two\n").unwrap();
        let later = SystemTime::now() + std::time::Duration::from_secs(5);
        std::fs::File::options().write(true).open(&script).unwrap().set_modified(later).unwrap();
        let mut second = BTreeMap::new();
        apply_toolchain(&mut second, &toolchain(&script)).unwrap();
        assert_eq!(
            (first["OPENIDEA_ENV_FILE_EDIT"].as_str(), second["OPENIDEA_ENV_FILE_EDIT"].as_str()),
            ("one", "two")
        );
    }

    #[test]
    fn a_failing_or_missing_script_says_which_file() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("broken.sh");
        std::fs::write(&script, "echo nope >&2\nexit 3\n").unwrap();
        let err = apply_toolchain(&mut BTreeMap::new(), &toolchain(&script)).unwrap_err();
        assert!(err.message.contains("broken.sh") && err.message.contains("nope"), "{}", err.message);
        let missing = apply_toolchain(&mut BTreeMap::new(), &toolchain(&dir.path().join("none.sh"))).unwrap_err();
        assert!(missing.message.contains("none.sh"));
        // `~` is the home directory.
        let home_missing = Toolchain { environment_file: "~/openidea-no-such-env.sh".into(), ..Default::default() };
        let err = apply_toolchain(&mut BTreeMap::new(), &home_missing).unwrap_err();
        assert!(err.message.contains(&dirs::home_dir().unwrap().join("openidea-no-such-env.sh").display().to_string()));
        // No file configured: nothing runs.
        let mut env = BTreeMap::new();
        apply_toolchain(&mut env, &Toolchain::default()).unwrap();
        assert!(env.is_empty());
    }
}
