//! Automatic Go selection is local to a launch. Never probe every installed SDK with "go version":
//! that command itself can switch toolchains or download one.
use crate::{exe, pinned};
use ide_core::{CancellationToken, process::host_var_os_in, version_managers::Tool};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

type Env = BTreeMap<String, String>;
// Stable Go 1.x releases, compared numerically (including the patch required by go.mod).
type Version = (u32, u32);

fn version(text: &str) -> Option<Version> {
    let mut fields = text.trim().trim_start_matches("go").strip_prefix("1.")?.split('.');
    let minor = fields.next()?.parse().ok()?;
    let patch = fields.next().unwrap_or("0").parse().ok()?;
    fields.next().is_none().then_some((minor, patch))
}

fn read(file: &Path) -> Option<String> {
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > 1024 * 1024 {
        return None;
    }
    std::fs::read_to_string(file).ok()
}

fn sdk_version(root: &Path) -> Option<Version> {
    version(read(&root.join("VERSION"))?.lines().next()?)
}

#[derive(Debug, Default, PartialEq)]
struct Requirements {
    minimum: Version,
    toolchain: Option<Version>,
}

fn requirements(text: &str) -> Option<Requirements> {
    let mut req = Requirements::default();
    for line in text.lines() {
        let mut words = line.split("//").next()?.split_whitespace();
        match words.next() {
            Some("go") => req.minimum = version(words.next()?)?,
            // Leave "default", custom distributions and prereleases to Go.
            Some("toolchain") => req.toolchain = Some(version(words.next()?.strip_prefix("go")?)?),
            _ => continue,
        }
        if words.next().is_some() {
            return None;
        }
    }
    Some(req)
}

fn project(dir: &Path, work: Option<&str>) -> Option<Requirements> {
    let nearest = |name: &str| dir.ancestors().map(|d| d.join(name)).find(|p| p.is_file());
    let file = match work {
        Some("off") => None,
        None | Some("" | "auto") => nearest("go.work"),
        Some(path) if Path::new(path).is_absolute() => Some(PathBuf::from(path)),
        Some(_) => return None,
    };
    match file.or_else(|| nearest("go.mod")) {
        Some(file) => requirements(&read(&file)?),
        None => Some(Requirements::default()),
    }
}

// pkg/goversion/compat.go in the corresponding Delve releases. 1.25.0 still used
// 1.24's limits. Unknown versions must keep Delve's own compatibility check.
fn delve_range(output: &str) -> Option<(u32, u32)> {
    let release = output.lines().find_map(|l| l.trim().strip_prefix("Version:"))?;
    match version(release)? {
        (22, _) => Some((19, 22)),
        (23, _) => Some((21, 23)),
        (24, _) | (25, 0) => Some((21, 24)),
        (25, _) => Some((22, 25)),
        (26, _) => Some((24, 26)),
        (27, _) => Some((25, 27)),
        _ => None,
    }
}

fn choose(
    current: Option<Version>,
    project: Requirements,
    (min, max): (u32, u32),
    candidates: impl IntoIterator<Item = (Version, PathBuf)>,
) -> Option<PathBuf> {
    let preferred = project.toolchain.filter(|v| *v >= project.minimum);
    let minimum = project.minimum.max((min, 0)).max(preferred.unwrap_or_default());
    if current.is_some_and(|v| v >= minimum && v.0 <= max) {
        return None;
    }
    candidates
        .into_iter()
        // Prefer the named toolchain, allowing a later patch on the same Go release.
        .filter(|(v, _)| *v >= minimum && v.0 <= max && preferred.is_none_or(|p| v.0 == p.0))
        .min_by_key(|(v, _)| {
            (preferred != Some(*v), v.0.abs_diff(current.map_or(minimum.0, |v| v.0)), std::cmp::Reverse(v.1))
        })
        .map(|(_, root)| root)
}

fn host_tools() -> PathBuf {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        os => os,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        "x86" => "386",
        arch => arch,
    };
    format!("pkg/tool/{os}_{arch}").into()
}

fn local_sdks(search: &std::ffi::OsStr) -> impl Iterator<Item = (Version, PathBuf)> + '_ {
    let on_path = std::env::split_paths(search).filter(|bin| bin.is_absolute()).filter_map(|bin| {
        let go = ide_core::canonicalize(bin.join(exe("go"))).ok()?;
        Some(go.parent()?.parent()?.to_path_buf())
    });
    let others = std::iter::once_with(crate::discover::go_installations).flatten().map(|(root, _)| root);
    let compiler = host_tools().join(exe("compile"));
    on_path.chain(others).filter_map(move |root| {
        // A module cache may also hold a toolchain downloaded for a different host.
        let bin = std::env::join_paths([root.join("bin")]).ok()?;
        if !root.is_absolute()
            || !root.join(&compiler).is_file()
            || ide_core::tool_path::find_command("go", &bin, &root).is_none()
        {
            return None;
        }
        Some((sdk_version(&root)?, root))
    })
}

fn explicit<'a>(env: &'a Env, key: &str) -> Option<&'a String> {
    env.get(key).or_else(|| {
        if !cfg!(windows) {
            return None;
        }
        env.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v)
    })
}

fn setting(dir: &Path, env: &Env, key: &str) -> Option<String> {
    explicit(env, key)
        .cloned()
        .or_else(|| host_var_os_in(dir, key).map(|s| s.to_string_lossy().into_owned()))
        .filter(|v| !v.is_empty())
}

/// `go env -w` settings survive even when the shell exports no Go variables.
fn saved_environment(dir: &Path, env: &Env) -> Option<String> {
    let file = match setting(dir, env, "GOENV") {
        Some(s) if s == "off" => return None,
        Some(s) => dir.join(s),
        None => dirs::config_dir()?.join("go/env"),
    };
    read(&file)
}

fn automatic(dir: &Path, env: &Env, range: (u32, u32)) -> Option<PathBuf> {
    if explicit(env, "PATH").is_some() || setting(dir, env, "GOROOT").is_some() {
        return None;
    }
    let req = project(dir, setting(dir, env, "GOWORK").as_deref())?;
    if range.0 == 0 && req == Requirements::default() {
        return None;
    }
    let path = ide_core::tool_path::search_path_in(dir);
    let current = match ide_core::tool_path::find_command("go", &path, dir) {
        Some(go) => {
            // Unknown wrappers and version manager shims retain control.
            let real = ide_core::canonicalize(go).ok()?;
            Some(sdk_version(real.parent()?.parent()?)?)
        }
        None => None,
    };
    let root = choose(current, req, range, local_sdks(&path))?;
    let saved = saved_environment(dir, env).unwrap_or_default();
    let value = |prefix: &str| saved.lines().find_map(|line| line.strip_prefix(prefix)).filter(|s| !s.is_empty());
    let policy = setting(dir, env, "GOTOOLCHAIN");
    if value("GOROOT=").is_some()
        || policy.as_deref().or_else(|| value("GOTOOLCHAIN=")).is_some_and(|p| p != "auto")
        || pinned::pinned_version(dir, Tool::Go).is_some()
    {
        return None;
    }
    tracing::debug!(cwd = %dir.display(), goroot = %root.display(), "Selected local Go SDK");
    Some(root)
}

/// A workspace member may be outside the opened folder, or have a nearer go.work.
/// Only opt it into the project's workspace if the module is explicitly listed.
pub(crate) fn use_workspace(root: &Path, dir: &Path, env: &mut Env) {
    let file = root.join("go.work");
    if !file.is_file()
        || setting(dir, env, "GOWORK").is_some()
        || dir.ancestors().find(|d| d.join("go.work").is_file()) == Some(root)
    {
        return;
    }
    let Some(module) = dir.ancestors().find(|d| d.join("go.mod").is_file()) else { return };
    let Some(text) = read(&file) else { return };
    let Ok(module) = ide_core::canonicalize(module) else { return };
    if ide_core::go::work_modules(&text).iter().any(|m| ide_core::canonicalize(root.join(m)).is_ok_and(|p| p == module))
        && let Ok(file) = ide_core::canonicalize(file)
    {
        env.insert("GOWORK".into(), file.to_string_lossy().into_owned());
    }
}

pub(crate) fn project_compiler(dir: &Path, env: &Env) -> Option<PathBuf> {
    automatic(dir, env, (0, u32::MAX))
}

fn use_sdk(dir: &Path, env: &mut Env, root: &Path) {
    let path = ide_core::tool_path::search_path_in(dir);
    let dirs = std::iter::once(root.join("bin")).chain(std::env::split_paths(&path));
    if let Ok(path) = std::env::join_paths(dirs) {
        env.insert("GOROOT".into(), root.to_string_lossy().into_owned());
        env.insert("PATH".into(), path.to_string_lossy().into_owned());
    }
}

/// Apply at launch, not when listing or saving configurations.
pub fn match_run_compiler(root: &Path, dir: &Path, config: &mut ide_run::RunConfig) {
    // Env files are resolved by ide-run after this step. Don't shadow their settings.
    if !config.extras.include_system_env || !config.extras.env_files.is_empty() {
        return;
    }
    use_workspace(root, dir, &mut config.env);
    if matches!(config.command.as_str(), "go" | "go.exe")
        && let Some(root) = project_compiler(dir, &config.env)
    {
        use_sdk(dir, &mut config.env, &root);
        config.command = root.join("bin").join(exe("go")).to_string_lossy().into_owned();
    }
}

pub(crate) fn server_compiler(dir: &Path, env: &Env) -> Option<PathBuf> {
    // gopls/internal/util/goversion.OldestSupported concerns the go command that
    // gopls invokes, not the language version of the module or the gopls build.
    automatic(dir, env, (21, u32::MAX))
}

/// Only Delve's local debug/test modes compile a program. A custom compiler,
/// an attach request or a prebuilt executable must never be redirected.
pub fn match_debug_compiler(root: &Path, env: &mut Env, extra: Option<&str>, dlv: &Path, cancel: &CancellationToken) {
    let Some(extra) = extra.and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok()) else { return };
    let Some(dir) = extra["__goBuildDir"].as_str().map(Path::new) else { return };
    if !matches!(extra["mode"].as_str(), Some("debug" | "test")) || extra.get("debugServer").is_some() {
        return;
    }
    use_workspace(root, dir, env);
    if !matches!(extra["__goExecutable"].as_str(), Some("go" | "go.exe"))
        || env.contains_key("GOROOT")
        || env.contains_key("PATH")
    {
        return;
    }
    let range = crate::exec::query_in_cancellable(dlv, &["version"], dir, &[], Duration::from_secs(2), cancel)
        .as_deref()
        .and_then(delve_range);
    if !cancel.is_cancelled()
        && let Some(root) = automatic(dir, env, range.unwrap_or((0, u32::MAX)))
    {
        use_sdk(dir, env, &root);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_go_matches_delve_without_lowering_the_module_requirement() {
        let range = delve_range("Delve Debugger\nVersion: 1.27.0\nBuild: $Id$").unwrap();
        let choices = || ["1.27.1", "1.25.5", "1.25.11", "1.26.10", "1.28.0"].map(|s| (version(s).unwrap(), s.into()));
        let pick = |go, text| choose(version(go), requirements(text).unwrap(), range, choices());
        assert_eq!(pick("1.24.13", "go 1.22"), Some("1.25.11".into()));
        assert_eq!(pick("1.25.0", "go 1.22"), None);
        assert_eq!(pick("1.24.13", "go 1.25.12"), Some("1.26.10".into()));
        assert_eq!(pick("1.28.0", "go 1.26"), Some("1.27.1".into()));
        assert_eq!(pick("1.28.0", "go 1.28"), None);
        assert_eq!(pick("1.24.13", "go 1.22\ntoolchain go1.24.13"), None);
        assert_eq!(pick("1.24.13", "go 1.22\ntoolchain go1.25.5"), Some("1.25.5".into()));
        assert_eq!(pick("1.24.13", "go 1.22\ntoolchain go1.25.7"), Some("1.25.11".into()));
        assert_eq!(pick("1.24.13", "go 1.22\ntoolchain go1.26.10"), Some("1.26.10".into()));
        assert_eq!(delve_range("Version: 1.25.0"), Some((21, 24)));
        assert_eq!(delve_range("Version: 1.25.1"), Some((22, 25)));
        assert_eq!(delve_range("Version: 1.28.0"), None);
        assert_eq!(delve_range("Version: 1.27.0-dev"), None);
        assert_eq!(requirements("go 1.23\ntoolchain default"), None);
        assert_eq!(requirements("go 1.25rc1"), None);
    }

    #[test]
    fn workspace_controls_module_toolchain_unless_disabled() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let dir = root.join("services/team/backend/cmd/api");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(root.join("go.work"), "go 1.26.1 // workspace\n").unwrap();
        std::fs::write(root.join("services/team/backend/go.mod"), "module example.com/api\ngo 1.22\n").unwrap();
        assert_eq!(project(&dir, None).unwrap().minimum, (26, 1));
        assert_eq!(project(&dir, Some("off")).unwrap().minimum, (22, 0));
        assert_eq!(project(&dir, Some(root.join("go.work").to_str().unwrap())).unwrap().minimum, (26, 1));
    }

    #[test]
    fn only_declared_external_modules_inherit_the_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("work");
        for name in ["work", "api", "other"] {
            std::fs::create_dir_all(base.join(name)).unwrap();
            std::fs::write(base.join(name).join("go.mod"), "module example.com/app\ngo 1.22\n").unwrap();
        }
        let file = root.join("go.work");
        std::fs::write(&file, "go 1.25.2\nuse ../api\n").unwrap();
        ide_core::project_env::set(&base, vec![("GOWORK".into(), None)]);
        let mut env = Env::new();
        use_workspace(&root, &base.join("other"), &mut env);
        assert!(env.is_empty());
        use_workspace(&root, &base.join("api/cmd/server"), &mut env);
        assert_eq!(env["GOWORK"], file.to_string_lossy());
        env.insert("GOWORK".into(), "off".into());
        use_workspace(&root, &base.join("api"), &mut env);
        assert_eq!(env["GOWORK"], "off");
        ide_core::project_env::remove(&base);
    }

    #[cfg(unix)]
    #[test]
    fn launches_match_installed_compilers_and_leave_overrides_alone() {
        use serde_json::json;
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let dir = ide_core::canonicalize(tmp.path()).unwrap();
        let sdk = |v: &str| {
            let root = dir.join(v);
            fs::create_dir_all(root.join("bin")).unwrap();
            fs::write(root.join("VERSION"), format!("go{v}\ntime 2025-01-01\n")).unwrap();
            fs::create_dir_all(root.join(host_tools())).unwrap();
            fs::write(root.join(host_tools()).join("compile"), "").unwrap();
            fs::write(root.join("bin/go"), "#!/bin/sh\nexit 1\n").unwrap();
            fs::set_permissions(root.join("bin/go"), fs::Permissions::from_mode(0o755)).unwrap();
            root
        };
        let current = sdk("1.24.13");
        let selected = sdk("1.25.999");
        let path = std::env::join_paths([current.join("bin"), selected.join("bin")]).unwrap();
        ide_core::project_env::set(
            &dir,
            vec![
                ("PATH".into(), Some(path)),
                ("GOROOT".into(), None),
                ("GOTOOLCHAIN".into(), Some("auto".into())),
                ("GOENV".into(), Some("off".into())),
                ("GOWORK".into(), Some("off".into())),
            ],
        );
        fs::write(dir.join("go.mod"), "module example.com/app\ngo 1.22\n").unwrap();
        let dlv = dir.join("dlv");
        fs::write(&dlv, "#!/bin/sh\necho 'Version: 1.27.0'\n").unwrap();
        fs::set_permissions(&dlv, fs::Permissions::from_mode(0o755)).unwrap();
        let extra = json!({"__goBuildDir":dir, "__goExecutable":"go", "mode":"debug"}).to_string();
        let mut env = Env::new();
        match_debug_compiler(&dir, &mut env, Some(&extra), &dlv, &CancellationToken::new());
        assert_eq!(env["GOROOT"], selected.to_string_lossy());
        assert_eq!(std::env::split_paths(&env["PATH"]).next(), Some(selected.join("bin")));
        assert_eq!(server_compiler(&dir, &Env::new()), None);

        fs::write(dir.join("go.mod"), "module example.com/app\ngo 1.25.2\n").unwrap();
        let run = || {
            serde_json::from_value::<ide_run::RunConfig>(json!({
                "id":"go:run", "name":"go", "kind":"go", "command":"go", "args":["run","."],
                "env":{}, "detected":true, "isTest":false
            }))
            .unwrap()
        };
        let mut config = run();
        match_run_compiler(&dir, &dir, &mut config);
        assert_eq!(config.command, selected.join("bin/go").to_string_lossy());
        assert_eq!(server_compiler(&dir, &Env::new()), Some(selected));
        for (key, value) in [("GOROOT", "/explicit"), ("PATH", "/tools"), ("GOTOOLCHAIN", "local")] {
            let mut config = run();
            config.env.insert(key.into(), value.into());
            match_run_compiler(&dir, &dir, &mut config);
            match_debug_compiler(&dir, &mut config.env, Some(&extra), &dlv, &CancellationToken::new());
            assert_eq!(config.command, "go");
            assert_eq!(config.env, Env::from([(key.into(), value.into())]));
            assert_eq!(server_compiler(&dir, &config.env), None);
        }
        let mut config = run();
        config.extras.env_files.push(".env".into());
        match_run_compiler(&dir, &dir, &mut config);
        assert_eq!(config.command, "go");
        assert!(config.env.is_empty());
        let goenv = dir.join("env");
        fs::write(&goenv, "GOROOT=/explicit\n").unwrap();
        let env = Env::from([("GOENV".into(), goenv.to_string_lossy().into_owned())]);
        assert_eq!(server_compiler(&dir, &env), None);
        ide_core::project_env::remove(&dir);
    }
}
