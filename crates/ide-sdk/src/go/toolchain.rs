//! Validate the SDK already selected for this launch, when Go may not switch to a newer one itself.
//! Leave unknown version formats to Go.
use ide_core::{IdeError, IdeResult, tool_path};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

type Env = BTreeMap<String, String>;
type Version = (u32, u32, u32);

pub(super) fn version(value: &str) -> Option<Version> {
    let mut fields = value.split('.');
    let major = fields.next()?.parse().ok()?;
    let minor = fields.next()?.parse().ok()?;
    let patch = fields.next().unwrap_or("0").parse().ok()?;
    fields.next().is_none().then_some((major, minor, patch))
}

/// The `go` directive. The `toolchain` one only suggests what Go should switch to: an SDK that
/// may not switch ignores it.
fn requirement(text: &str) -> Option<(Version, &str)> {
    text.lines().find_map(|line| {
        let mut words = line.split("//").next()?.split_whitespace();
        if words.next()? != "go" {
            return None;
        }
        let value = words.next()?;
        words.next().is_none().then_some((version(value)?, value))
    })
}

/// Whether Go stops at the selected SDK instead of running the version the module needs, which it
/// downloads by default (`GOTOOLCHAIN=auto`). `None` when Go doesn't tell.
fn stays_local(dir: &Path, go: &Path, env: &Env, setting: Option<String>) -> Option<bool> {
    let value = match setting.filter(|v| !v.trim().is_empty()) {
        Some(value) => value,
        // The local SDK answers this itself, from `go env -w` and its own go.env.
        None => {
            let mut cmd = std::process::Command::new(go);
            cmd.args(["env", "GOTOOLCHAIN"]).current_dir(dir).envs(env);
            crate::exec::query_command(cmd, std::time::Duration::from_secs(2))?
        }
    };
    Some(value.trim() == "local")
}

fn manifest(dir: &Path, work: Option<&str>) -> Option<PathBuf> {
    let nearest = |name: &str| dir.ancestors().map(|d| d.join(name)).find(|p| p.is_file());
    match work {
        Some("off") => nearest("go.mod"),
        None | Some("" | "auto") => nearest("go.work").or_else(|| nearest("go.mod")),
        Some(path) if Path::new(path).is_absolute() => Some(path.into()),
        _ => None,
    }
}

fn read(file: &Path) -> Option<String> {
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > 1024 * 1024 {
        return None;
    }
    std::fs::read_to_string(file).ok()
}

fn sdk_version(dir: &Path, go: &Path, env: &Env) -> Option<String> {
    let real = ide_core::canonicalize(go).ok()?;
    if let Some(root) = real.parent()?.parent()
        && let Some(text) = read(&root.join("VERSION"))
        && let Some(v) = text.lines().next()?.strip_prefix("go")
    {
        return Some(v.to_owned());
    }
    // A version-manager shim may have no adjacent VERSION file. Probe it in the
    // launch directory without letting Go download or switch to another toolchain.
    let mut cmd = std::process::Command::new(go);
    cmd.arg("version").current_dir(dir).envs(env).env("GOTOOLCHAIN", "local");
    let output = crate::exec::query_command(cmd, std::time::Duration::from_secs(2))?;
    Some(output.strip_prefix("go version go")?.split_whitespace().next()?.to_owned())
}

pub(super) fn check_sdk(dir: &Path, go: &Path, env: &Env) -> IdeResult<()> {
    let setting = |key: &str| {
        env.get(key).cloned().or_else(|| ide_core::process::host_var_os_in(dir, key).and_then(|v| v.into_string().ok()))
    };
    if setting("GO111MODULE").as_deref() == Some("off") {
        return Ok(());
    }
    let work = setting("GOWORK");
    let Some(file) = manifest(dir, work.as_deref()) else { return Ok(()) };
    let Some(text) = read(&file) else { return Ok(()) };
    let Some((minimum, required)) = requirement(&text) else { return Ok(()) };
    let Some(current) = sdk_version(dir, go, env) else { return Ok(()) };
    if version(&current).is_some_and(|v| v < minimum) && stays_local(dir, go, env, setting("GOTOOLCHAIN")) == Some(true)
    {
        return Err(IdeError::invalid(format!(
            "The selected Go SDK is Go {current}. The go directive in {} requires Go {required} or newer. Choose a compatible SDK in Settings › Languages & Frameworks › Go.",
            file.display()
        )).with_tool("go"));
    }
    Ok(())
}

/// Check the effective build directory and environment before any Go command runs.
pub fn check_run_sdk(root: &Path, config: &ide_run::RunConfig) -> IdeResult<()> {
    let name = Path::new(&config.command).file_name().and_then(|name| name.to_str());
    if !matches!(name, Some("go" | "go.exe")) {
        return Ok(());
    }
    let params = &config.extras.params;
    let dir = if params.contains_key("goKind") {
        let mut dir = root.join(params.get("module").map(String::as_str).unwrap_or("."));
        if params.get("scope").is_some_and(|s| s == "directory")
            && let Some(target) = params.get("target")
        {
            dir.push(target);
        }
        dir
    } else {
        if !matches!(config.args.first().map(String::as_str), Some("run" | "build" | "test" | "install")) {
            return Ok(());
        }
        ide_run::wrap::run_dir(root, config)
    };
    let search = ide_run::wrap::search_path_in(config, &dir);
    let Some(go) = tool_path::find_command(&config.command, &search, &dir) else { return Ok(()) };
    let mut env = ide_run::resolved_env(root, config)?;
    if !config.extras.include_system_env {
        for key in ["GOWORK", "GO111MODULE"] {
            env.entry(key.into()).or_default();
        }
    }
    check_sdk(&dir, &go, &env)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn sdk(root: &Path, release: &str) -> PathBuf {
        let dir = root.join(release);
        let bin = dir.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let exe = bin.join(crate::exe("go"));
        fs::write(&exe, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::write(dir.join("VERSION"), format!("go{release}\ntime 2026-01-01\n")).unwrap();
        exe
    }

    #[test]
    fn a_newer_sdk_on_path_does_not_replace_the_selected_one() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let old = sdk(root, "1.24.9");
        let new = sdk(root, "1.25.11");
        let path = std::env::join_paths([old.parent().unwrap(), new.parent().unwrap()]).unwrap();
        let module = root.join("services/api");
        fs::create_dir_all(&module).unwrap();
        fs::write(module.join("go.mod"), "module demo\ngo 1.24.10 // patch\ntoolchain default\n").unwrap();
        let mut config: ide_run::RunConfig = serde_json::from_value(json!({
            "id":"go:run","name":"go","kind":"go","command":"go","args":["build","."],
            "env":{"PATH":path.to_str().unwrap(),"GOWORK":"off","GOTOOLCHAIN":"local"},"detected":true,"isTest":false,
            "params":{"goKind":"build","module":"services","scope":"directory","target":"api"}
        }))
        .unwrap();
        let err = check_run_sdk(root, &config).unwrap_err();
        assert!(
            err.message.contains("1.24.9") && err.message.contains("1.24.10") && err.message.contains("go.mod"),
            "{err}"
        );
        assert!(matches!(err.data, Some(ide_core::error::ErrorData::Tool {tool, missing: false}) if tool == "go"));
        assert_eq!(config.command, "go");
        config.command = new.to_string_lossy().into_owned();
        check_run_sdk(root, &config).unwrap();

        config.extras.params.clear();
        config.cwd = Some(module.into());
        config.env.remove("GOWORK");
        config.extras.env_files = vec!["run.env".into()];
        fs::write(root.join("run.env"), "GOWORK=auto\n").unwrap();
        fs::write(root.join("go.work"), "go 1.26\nuse ./services/api\n").unwrap();
        let err = check_run_sdk(root, &config).unwrap_err();
        assert!(err.message.contains("1.25.11") && err.message.contains("1.26"), "{err}");
        fs::write(root.join("run.env"), "GOWORK=off\n").unwrap();
        check_run_sdk(root, &config).unwrap();
    }

    #[test]
    fn gopath_mode_ignores_module_and_workspace_requirements() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let go = sdk(root, "1.24.13");
        fs::write(root.join("go.mod"), "module demo\ngo 1.25\n").unwrap();
        fs::write(root.join("go.work"), "go 1.26\nuse .\n").unwrap();
        for work in ["off", "auto"] {
            let env = Env::from([("GO111MODULE".into(), "off".into()), ("GOWORK".into(), work.into())]);
            check_sdk(root, &go, &env).unwrap();
        }
    }

    #[test]
    fn the_go_directive_follows_gowork() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let dir = root.join("mod/sub");
        fs::create_dir_all(&dir).unwrap();
        fs::write(root.join("mod/go.mod"), "module demo\ngo 1.25\n").unwrap();
        fs::write(root.join("go.work"), "go 1.25.2\nuse ./mod\n").unwrap();
        let go = sdk(root, "1.25.0");
        let check = |work: &str| {
            check_sdk(&dir, &go, &Env::from([("GOWORK".into(), work.into()), ("GOTOOLCHAIN".into(), "local".into())]))
        };
        let err = check("auto").unwrap_err();
        assert!(err.message.contains("go.work") && err.message.contains("1.25.2"), "{err}");
        check("off").unwrap();
        let external = root.join("other.work");
        fs::write(&external, "go 1.26\nuse ./mod\n").unwrap();
        let err = check(external.to_str().unwrap()).unwrap_err();
        assert!(err.message.contains("other.work") && err.message.contains("1.26"), "{err}");
    }

    #[test]
    fn delve_checks_the_compiler_before_resolving_targets_but_skips_prebuilt_binaries() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let go = sdk(root, "1.24.13");
        fs::write(root.join("go.mod"), "module demo\ngo 1.25.2\n").unwrap();
        let mut env = Env::from([
            ("PATH".into(), go.parent().unwrap().to_string_lossy().into_owned()),
            ("GOWORK".into(), "off".into()),
            ("GOTOOLCHAIN".into(), "local".into()),
        ]);
        for mode in ["debug", "test", "exec"] {
            let mut extra = Some(json!({"mode": mode, "__goBuildDir": root}).to_string());
            let result =
                crate::go::apply_to_debug(&mut env, &mut None, &mut Vec::new(), &mut extra, &Default::default());
            if mode == "exec" {
                result.unwrap();
            } else {
                let err = result.unwrap_err();
                assert!(err.message.contains("1.24.13") && err.message.contains("1.25.2"), "{err}");
            }
        }
    }

    #[test]
    fn an_sdk_that_may_switch_versions_is_left_to_go() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let go = sdk(root, "1.24.13");
        let check = |toolchain: &str| {
            check_sdk(
                root,
                &go,
                &Env::from([("GOWORK".into(), "off".into()), ("GOTOOLCHAIN".into(), toolchain.into())]),
            )
        };
        fs::write(root.join("go.mod"), "module demo\ngo 1.25.2\n").unwrap();
        for toolchain in ["auto", "path", "go1.25.2", "go1.24.13+auto"] {
            check(toolchain).unwrap();
        }
        check("local").unwrap_err();
        // Only a suggestion, which an SDK that may not switch ignores.
        fs::write(root.join("go.mod"), "module demo\ngo 1.24\ntoolchain go1.25.2\n").unwrap();
        check("local").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn shim_reports_its_own_version_without_switching_toolchains() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::write(root.join("go.mod"), "module demo\ngo 1.26\n").unwrap();
        fs::create_dir(root.join("shims")).unwrap();
        let go = root.join("shims/go");
        fs::write(
            &go,
            r#"#!/bin/sh
[ "$1 $2" = "env GOTOOLCHAIN" ] && cat "$GO_MODE"
[ "$GOTOOLCHAIN" = local ] && [ "$1" = version ] && echo 'go version go1.25.11 darwin/arm64'
true
"#,
        )
        .unwrap();
        fs::set_permissions(&go, fs::Permissions::from_mode(0o755)).unwrap();
        // Set with `go env -w` or in the SDK's go.env: only Go knows.
        let mode = root.join("mode");
        let env = Env::from([
            ("GOWORK".into(), "off".into()),
            ("GOTOOLCHAIN".into(), String::new()),
            ("GO_MODE".into(), mode.to_string_lossy().into_owned()),
        ]);
        fs::write(&mode, "auto\n").unwrap();
        check_sdk(root, &go, &env).unwrap();
        fs::write(&mode, "local\n").unwrap();
        let err = check_sdk(root, &go, &env).unwrap_err();
        assert!(err.message.contains("1.25.11"), "{err}");
    }
}
