//! Air replaces the local application launch only. Saved configurations keep their Go command.
mod target;

use crate::apply::setting_path;
use ide_core::settings::{GoAirMode, GoSettings};
use ide_core::{IdeError, IdeResult, tool_path::find_command};
use ide_run::{RunConfig, go, wrap};
use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum GoAirStatus {
    Active,
    Off,
    Direct,
    Missing,
    Invalid,
    Mismatch,
}

#[derive(Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GoAirPreview {
    pub status: GoAirStatus,
    pub config_file: Option<String>,
}

impl GoAirPreview {
    fn new(status: GoAirStatus, file: Option<&Path>) -> Self {
        Self { status, config_file: file.map(ide_core::ipc_path::to_ipc) }
    }
}

fn config_in(dir: &Path) -> Option<PathBuf> {
    [".air.toml", ".config/air.toml"].into_iter().map(|name| dir.join(name)).find(|file| file.is_file())
}

/// Split `go run [build flags] package|files... [program args]` at the first program argument.
fn run_parts<'a>(args: &'a [String], flags: &go::BuildFlags) -> Option<(&'a [String], &'a [String])> {
    if flags.dry_run || flags.overrides_launch {
        return None;
    }
    let mut i = flags.target_index;
    let first = args.get(i)?;
    i += 1;
    if first.contains('@') && !first.ends_with(".go") {
        // Versioned tools are launched by go run outside the current module.
        return None;
    }
    if first.ends_with(".go") {
        while args.get(i).is_some_and(|a| a.ends_with(".go")) {
            i += 1;
        }
    }
    Some(args.split_at(i))
}

fn powershell_quote(arg: &str) -> String {
    let mut quoted = String::from("'");
    for c in arg.chars() {
        // PowerShell also treats typographic single quotes as delimiters.
        if matches!(c, '\'' | '‘' | '’' | '‚' | '‛') {
            quoted.push(c);
        }
        quoted.push(c);
    }
    quoted.push('\'');
    quoted
}

// Air's runner/util_windows.go switched from cmd to PowerShell in 1.62,
// reverted in 1.63.9 and switched back in 1.64. Inspect the binary without starting Air.
fn uses_windows_cmd(build_info: &str) -> bool {
    let module = build_info.lines().find_map(|line| {
        let mut fields = line.split_whitespace();
        match (fields.next()?, fields.next()?) {
            ("mod", "github.com/air-verse/air" | "github.com/cosmtrek/air") => fields.next(),
            _ => None,
        }
    });
    // Older release binaries carry the version only in the Go linker flags.
    let version = match module {
        Some("(devel)") => {
            build_info.split_once("main.airVersion=").and_then(|(_, s)| s.split(['\\', '"', ' ']).next())
        }
        Some(v) => Some(v.trim_end_matches("+dirty")),
        None => None,
    };
    version
        .and_then(|v| super::toolchain::version(v.trim_start_matches('v')))
        .is_some_and(|v| v < (1, 62, 0) || v == (1, 63, 9))
}

// Air joins the arguments after -- into a shell command too.
fn quote(arg: &str) -> String {
    if cfg!(windows) { powershell_quote(arg) } else { format!("'{}'", arg.replace('\'', "'\\''")) }
}

fn command(executable: &str) -> String {
    if cfg!(windows) { format!("& {}", quote(executable)) } else { quote(executable) }
}

fn in_dir(dir: &Path, cmd: String) -> String {
    let path = quote(&dir.to_string_lossy());
    if cfg!(windows) {
        format!("Set-Location -LiteralPath {path} -ErrorAction Stop; {cmd}")
    } else {
        format!("cd {path} && {cmd}")
    }
}

/// Returns whether Air replaced the Go command after SDK, build flags and module environment were applied.
pub fn prepare_air(root: &Path, config: &mut RunConfig, settings: &GoSettings) -> IdeResult<bool> {
    Ok(resolve_air(root, config, settings, false)?.status == GoAirStatus::Active)
}

/// Resolve the same inputs as Run, without creating output directories or launching anything.
pub fn preview_air(root: &Path, mut config: RunConfig, settings: &GoSettings) -> IdeResult<GoAirPreview> {
    resolve_air(root, &mut config, settings, true)
}

fn resolve_air(root: &Path, config: &mut RunConfig, settings: &GoSettings, preview: bool) -> IdeResult<GoAirPreview> {
    use GoAirStatus::*;
    let direct = || Ok(GoAirPreview::new(Direct, None));
    if config.kind != "go"
        || config.is_test
        || config.extras.target.as_ref().is_some_and(|s| !s.is_empty())
        || ide_run::is_plugin_owned(config)
        || wrap::program_name(&config.command) != "go"
    {
        return direct();
    }
    // Only interactive launches ask about missing Air. Never keep the answer in a saved configuration.
    let launch = config.extras.params.remove("__airLaunch");
    // The application needs direct access to redirected input.
    if launch.as_deref() == Some("skip") || config.extras.stdin_file.is_some() {
        return direct();
    }
    let p = &config.extras.params;
    let mode = match p.get("airMode").map(String::as_str) {
        Some("off") => GoAirMode::Off,
        Some("always") => GoAirMode::Always,
        _ => settings.air_mode,
    };
    if mode == GoAirMode::Off {
        return Ok(GoAirPreview::new(Off, None));
    }
    let module =
        if p.contains_key("goKind") { ide_run::scope::owner(root, config) } else { wrap::run_dir(root, config) };
    if mode == GoAirMode::Auto
        && !module.join(".air.toml").is_file()
        && (module == root || !root.join(".air.toml").is_file())
    {
        return direct();
    }
    let env = ide_run::resolved_env(root, config)?;
    let flags = go::build_flags(root, config, &env);
    let (build_args, program) = match (config.args.first().map(String::as_str), p.get("goKind").map(String::as_str)) {
        (Some("run"), None) => {
            let Some((build, program)) = run_parts(&config.args[1..], &flags) else {
                return direct();
            };
            (Some(build), program.to_vec())
        }
        (Some("build"), Some("build")) if p.get("runAfterBuild").is_some_and(|v| v == "true") => {
            if flags.dry_run || flags.overrides_launch {
                return direct();
            }
            (None, go::program_args(config)?)
        }
        _ => return direct(),
    };

    // An explicit selection belongs to this run only. Otherwise prefer the module and project.
    let custom = p.get("airConfig").filter(|_| p.get("airMode").is_some_and(|s| s == "always"));
    let (cwd, file) = if let Some(file) = custom.and_then(|value| setting_path(&module, value)) {
        (module.as_path(), Some(file))
    } else if let Some(file) = config_in(&module) {
        (module.as_path(), Some(file))
    } else if module != root
        && let Some(file) = config_in(root)
    {
        (root, Some(file))
    } else {
        (module.as_path(), setting_path(&module, &settings.air_config))
    };
    let status = |state| GoAirPreview::new(state, file.as_deref());
    // Air changes directory before running its build, even when air_wd came from an env file.
    let air_wd =
        env.get("air_wd").filter(|s| !s.is_empty()).map(|wd| ide_core::project_roots::resolve(cwd, Path::new(wd)));
    let build_dir = air_wd.as_deref().unwrap_or(cwd);
    if file.is_none() && build_dir != cwd {
        return direct();
    }
    if let Some(file) = &file
        && file.is_file()
        && target::mismatches(file, build_dir, &module, config, &flags)
    {
        return Ok(status(Mismatch));
    }

    let path = setting_path(&module, &settings.air_path);
    let tool = path.as_deref().unwrap_or(Path::new("air")).to_string_lossy();
    let air = find_command(&tool, &wrap::search_path_in(config, &module), &module).or_else(|| {
        // A run's PATH may omit the IDE's managed tools, even immediately after installation.
        if path.is_some() || !config.env.keys().any(|k| k.eq_ignore_ascii_case("PATH")) {
            return None;
        }
        find_command("air", &std::env::var_os("PATH")?, &module)
    });
    let Some(air) = air else {
        if preview || launch.as_deref() != Some("prompt") {
            return Ok(status(if path.is_some() { Invalid } else { Missing }));
        }
        if path.is_some() {
            return Err(IdeError::unavailable(format!(
                "Air executable not found: {tool}. Check the path in Go settings."
            ))
            .with_tool("air"));
        }
        return Err(IdeError::missing_tool("air"));
    };
    if let Some(file) = &file
        && !file.is_file()
    {
        if preview {
            return Ok(status(Invalid));
        }
        return Err(IdeError::invalid(format!("Air configuration file not found: {}", file.display())));
    }
    if preview {
        return Ok(status(Active));
    }
    if cfg!(windows) && (file.is_none() || !program.is_empty()) {
        let mut probe = std::process::Command::new(&config.command);
        probe.args(["version", "-m"]).arg(&air).current_dir(cwd).envs(&env).env("GOTOOLCHAIN", "local");
        if crate::exec::query_command(probe, std::time::Duration::from_secs(2)).is_some_and(|s| uses_windows_cmd(&s)) {
            if launch.as_deref() == Some("prompt") {
                return Err(IdeError::unavailable(
                    "This version of Air uses cmd.exe. Update Air to run PowerShell commands.",
                )
                .with_tool("air"));
            }
            return direct();
        }
    }
    let mut args = Vec::new();
    if let Some(file) = &file {
        args.extend(["-c".into(), file.to_string_lossy().into_owned()]);
    } else {
        // Air's default builds ".". Keep the selected cmd package, files and SDK instead.
        let mut build = command(&config.command);
        if let Some(target) = build_args {
            let binary = format!("./tmp/{}", go::binary_name(config));
            build.push_str(&format!(" build -o {binary}"));
            args.extend(["--build.full_bin".into(), binary]);
            for arg in target {
                build.push(' ');
                build.push_str(&quote(arg));
            }
        } else {
            let Some(go::Plan { build: compile, run: Some(run) }) = go::plan(root, config)? else {
                return direct();
            };
            for arg in &compile.args {
                build.push(' ');
                build.push_str(&quote(arg));
            }
            let dir = wrap::run_dir(root, &compile);
            if dir != module {
                build = in_dir(&dir, build);
            }
            if cfg!(windows) {
                args.extend(["--build.entrypoint".into(), run.command]);
            } else {
                let dir = wrap::run_dir(root, &run);
                let mut binary = command(&run.command);
                if dir != module {
                    binary = in_dir(&dir, binary);
                }
                args.extend(["--build.full_bin".into(), binary]);
            }
        }
        args.extend(["--build.cmd".into(), build, "--build.stop_on_error=true".into()]);
    }
    if !program.is_empty() {
        args.push("--".into());
        args.extend(program.iter().map(|a| quote(a)));
    }
    config.command = air.to_string_lossy().into_owned();
    config.cwd = Some(cwd.to_path_buf().into());
    config.args = args;
    config.extras.params.remove("goKind");
    Ok(status(Active))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn run(args: &[&str]) -> RunConfig {
        serde_json::from_value(json!({
            "id":"go:run:api", "name":"go", "kind":"go", "command":"go", "args":args,
            "env":{"PORT":"8181"}, "detected":true, "isTest":false
        }))
        .unwrap()
    }

    fn enabled() -> GoSettings {
        GoSettings {
            air_mode: GoAirMode::Always,
            air_path: std::env::current_exe().unwrap().to_string_lossy().into_owned(),
            ..Default::default()
        }
    }

    #[test]
    fn powershell_preserves_literal_quotes_in_paths_and_arguments() {
        assert_eq!(powershell_quote("O’Brien's [app] $env:Path"), "'O’’Brien''s [app] $env:Path'");
        assert_eq!(powershell_quote("‘’‚‛"), "'‘‘’’‚‚‛‛'");
    }

    #[test]
    fn recognizes_air_versions_that_run_windows_commands_through_cmd() {
        let info = |v: &str| format!("air.exe: go1.25.1\n\tmod\tgithub.com/air-verse/air\t{v}\th1:hash\n");
        for v in ["v1.61.7", "v1.63.9", "v1.63.9+dirty"] {
            assert!(uses_windows_cmd(&info(v)));
        }
        for v in ["v1.62.0", "v1.63.8", "v1.64.0", "v1.65.3+dirty", "(devel)"] {
            assert!(!uses_windows_cmd(&info(v)));
        }
        let release = info("(devel)") + r#"build -ldflags="-X \"main.airVersion=1.61.7\"""#;
        assert!(uses_windows_cmd(&release));
        assert!(!uses_windows_cmd("dep github.com/air-verse/air v1.63.9"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_air_command_changes_directory_and_passes_literal_arguments() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("O’Brien's app [1]");
        std::fs::create_dir(&dir).unwrap();
        let arg = "O’Brien's file & $env:Path ‘quoted’ ‚‛";
        let output = format!("{} {}", command("Write-Output"), quote(arg));
        let cmd = in_dir(
            &dir,
            format!(
                "if ((Get-Location).Path -ne $env:EXPECTED_DIR -or ({output}) -cne $env:EXPECTED_ARG) {{ exit 1 }}"
            ),
        );
        let status = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &cmd])
            .env("EXPECTED_DIR", &dir)
            .env("EXPECTED_ARG", arg)
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn worker_never_starts_a_shared_api_build_and_can_select_its_own_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let shared = root.join(".air.toml");
        std::fs::write(&shared, "[build]\ncmd = 'go build -o ./tmp/server ./cmd/api'").unwrap();
        let mut worker = run(&["run", "./cmd/worker", "--name", "two words"]);
        let settings = GoSettings { air_mode: GoAirMode::Auto, ..enabled() };
        let preview = preview_air(root, worker.clone(), &settings).unwrap();
        assert_eq!(preview.status, GoAirStatus::Mismatch);
        assert_eq!(preview.config_file.unwrap(), ide_core::ipc_path::to_ipc(&shared));
        let before = worker.clone();
        assert!(!prepare_air(root, &mut worker, &settings).unwrap());
        assert_eq!(worker, before);

        let mut api = run(&["run", "./cmd/api"]);
        assert_eq!(preview_air(root, api.clone(), &settings).unwrap().status, GoAirStatus::Active);
        api.extras.params.insert("airMode".into(), "off".into());
        assert_eq!(preview_air(root, api.clone(), &settings).unwrap().status, GoAirStatus::Off);
        assert!(!prepare_air(root, &mut api, &settings).unwrap());

        let off = GoSettings { air_mode: GoAirMode::Off, ..settings };
        let path = root.join("worker.toml");
        std::fs::write(&path, "[build]\ncmd = 'go build -o ./tmp/worker ./cmd/worker'").unwrap();
        worker.extras.params.insert("airConfig".into(), "worker.toml".into());
        assert_eq!(preview_air(root, worker.clone(), &off).unwrap().status, GoAirStatus::Off);
        worker.extras.params.insert("airMode".into(), "always".into());
        let preview = preview_air(root, worker.clone(), &off).unwrap();
        assert_eq!(preview.status, GoAirStatus::Active);
        assert_eq!(preview.config_file.unwrap(), ide_core::ipc_path::to_ipc(&path));
        assert!(prepare_air(root, &mut worker, &off).unwrap());
        assert_eq!(worker.args, ["-c", &path.to_string_lossy(), "--", "'--name'", "'two words'"]);
    }

    #[test]
    fn air_working_directory_from_env_file_cannot_redirect_the_build() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join(".air.toml"), "[build]\ncmd = 'go build .'").unwrap();
        std::fs::write(root.join(".env"), "air_wd=api\n").unwrap();
        let mut app = run(&["run", "."]);
        app.extras.env_files.push(".env".into());
        let preview = preview_air(root, app.clone(), &enabled()).unwrap();
        assert_eq!(preview.status, GoAirStatus::Mismatch);
        assert!(!prepare_air(root, &mut app, &enabled()).unwrap());
    }

    #[test]
    fn preview_has_no_build_side_effects_and_rechecks_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut config = run(&["build", "./cmd/worker"]);
        config.extras.params = serde_json::from_value(json!({
            "goKind": "build", "runAfterBuild": "true", "outputDir": "out", "target": "./cmd/worker"
        }))
        .unwrap();
        let settings = GoSettings { air_mode: GoAirMode::Auto, ..enabled() };
        assert_eq!(preview_air(root, config.clone(), &settings).unwrap().status, GoAirStatus::Direct);
        config.extras.params.insert("airMode".into(), "always".into());
        let preview = preview_air(root, config.clone(), &settings).unwrap();
        assert_eq!(preview.status, GoAirStatus::Active);
        assert!(preview.config_file.is_none());
        assert!(!root.join("out").exists());
        std::fs::write(root.join(".air.toml"), "[build]\ncmd = 'go build ./cmd/api'").unwrap();
        assert!(!prepare_air(root, &mut config, &settings).unwrap());
        config.extras.params.insert("airConfig".into(), "missing.toml".into());
        assert_eq!(preview_air(root, config.clone(), &settings).unwrap().status, GoAirStatus::Invalid);
        config.extras.target = Some("ssh".into());
        assert_eq!(preview_air(root, config, &settings).unwrap().status, GoAirStatus::Direct);
    }

    #[test]
    fn only_wraps_go_applications() {
        let root = Path::new(".");
        let mut app = run(&["run", "."]);
        let original = app.clone();
        prepare_air(root, &mut app, &GoSettings { air_mode: GoAirMode::Off, ..enabled() }).unwrap();
        assert_eq!(app, original);
        let mut plugin = original.clone();
        plugin.id = "plugin:sample:app".into();
        let mut build = run(&["build", "."]);
        build.extras.params.insert("goKind".into(), "build".into());
        build.extras.params.insert("runAfterBuild".into(), "false".into());
        for mut c in [
            plugin,
            build,
            run(&["test", "./..."]),
            run(&["mod", "tidy"]),
            run(&["generate", "."]),
            run(&["run", "-exec", "wrapper", "."]),
            run(&["run", "example.com/tool@latest"]),
        ] {
            let original = c.clone();
            prepare_air(root, &mut c, &enabled()).unwrap();
            assert_eq!(c, original);
        }
    }

    #[test]
    fn dry_runs_and_redirected_input_never_start_or_prompt_for_air() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join(".air.toml"), "").unwrap();
        let mut build = run(&["build", "-tags", "demo", "--n=true", "."]);
        build.extras.params = serde_json::from_value(json!({"goKind":"build", "runAfterBuild":"true"})).unwrap();
        let mut redirected_build = build.clone();
        redirected_build.args = vec!["build".into(), ".".into()];
        let mut changed_dir = build.clone();
        changed_dir.args = ["build", "-C", "./cmd/worker", "."].map(String::from).to_vec();
        let mut redirected_run = run(&["run", "."]);
        for c in [&mut redirected_build, &mut redirected_run] {
            c.extras.stdin_file = Some("input.txt".into());
        }
        let missing = GoSettings { air_path: "missing-air".into(), ..Default::default() };
        for original in [
            run(&["run", "-n", "."]),
            run(&["run", "--n", "main.go"]),
            run(&["run", "-tags", "demo", "-n=true", "./cmd/api"]),
            run(&["run", "-debug-trace", "trace.out", "-n", "."]),
            build,
            changed_dir,
            redirected_build,
            redirected_run,
        ] {
            for settings in [&enabled(), &missing] {
                let mut app = original.clone();
                app.extras.params.insert("__airLaunch".into(), "prompt".into());
                assert!(!prepare_air(tmp.path(), &mut app, settings).unwrap());
                assert_eq!(app, original);
            }
        }
    }

    #[test]
    fn goflags_dry_runs_respect_explicit_command_line_overrides() {
        let tmp = tempfile::tempdir().unwrap();
        let mut app = run(&["run", "."]);
        app.env.insert("GOFLAGS".into(), "-race -n".into());
        assert!(!prepare_air(tmp.path(), &mut app, &enabled()).unwrap());
        app.args.insert(1, "-n=false".into());
        assert!(prepare_air(tmp.path(), &mut app, &enabled()).unwrap());
    }

    #[test]
    fn goflags_exec_keeps_the_go_launcher() {
        let tmp = tempfile::tempdir().unwrap();
        let mut app = run(&["run", "."]);
        app.env.insert("GOFLAGS".into(), "-exec=my-wrapper".into());
        assert!(!prepare_air(tmp.path(), &mut app, &enabled()).unwrap());
    }

    #[test]
    fn goenv_dry_run_does_not_start_air_or_a_previous_build() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("go.env"), "GOFLAGS=-n\n").unwrap();
        let mut app = run(&["build", "."]);
        // The executable may run elsewhere. Go reads relative GOENV from its build directory.
        app.cwd = Some("runtime".into());
        app.extras.params = serde_json::from_value(json!({"goKind":"build", "runAfterBuild":"true"})).unwrap();
        app.env.insert("GOFLAGS".into(), String::new());
        app.env.insert("GOENV".into(), "go.env".into());
        assert!(!prepare_air(tmp.path(), &mut app, &enabled()).unwrap());
        assert!(go::plan(tmp.path(), &app).unwrap().unwrap().run.is_none());
        app.env.insert("GOFLAGS".into(), "-race".into());
        assert!(prepare_air(tmp.path(), &mut app, &enabled()).unwrap());
    }

    #[test]
    fn dry_run_flag_values_and_application_arguments_still_allow_air() {
        let tmp = tempfile::tempdir().unwrap();
        let settings = enabled();
        for mut app in [
            run(&["run", "-ldflags", "-n", ".", "-n"]),
            run(&["run", "--n=false", "main.go", "helper.go", "-n"]),
            run(&["run", "-n", "-n=0", "--", "./cmd/api", "-n"]),
        ] {
            assert!(prepare_air(tmp.path(), &mut app, &settings).unwrap());
            assert_eq!(app.command, settings.air_path);
            assert!(app.args.ends_with(&["--".into(), quote("-n")]));
        }
    }

    #[test]
    fn auto_detects_dot_air_on_each_run_and_off_always_wins() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module = root.join("service");
        std::fs::create_dir_all(module.join(".config")).unwrap();
        let mut original = run(&["run", "."]);
        original.cwd = Some("service".into());
        let auto = GoSettings { air_path: enabled().air_path, air_config: "missing.toml".into(), ..Default::default() };
        let missing = GoSettings { air_path: "missing-air".into(), ..auto.clone() };
        let off = GoSettings { air_mode: GoAirMode::Off, ..missing.clone() };
        for dir in [module.as_path(), root] {
            let file = dir.join(".air.toml");
            let target = if dir == root { "./service" } else { "." };
            std::fs::write(&file, format!("[build]\ncmd = 'go build {target}'")).unwrap();
            let mut app = original.clone();
            prepare_air(root, &mut app, &auto).unwrap();
            assert_eq!(app.args, ["-c", &file.to_string_lossy()]);
            assert_eq!(app.cwd.as_deref(), Some(dir));

            let mut app = original.clone();
            prepare_air(root, &mut app, &off).unwrap();
            assert_eq!(app, original);

            std::fs::remove_file(file).unwrap();
            prepare_air(root, &mut app, &missing).unwrap();
            assert_eq!(app, original);
        }
        std::fs::write(module.join(".config/air.toml"), "").unwrap();
        let mut app = original.clone();
        prepare_air(root, &mut app, &missing).unwrap();
        assert_eq!(app, original);
    }

    #[test]
    fn uses_module_cwd_and_separates_build_flags_from_program_arguments() {
        let tmp = tempfile::tempdir().unwrap();
        let mut c = run(&["run", "-tags", "demo", "./cmd/api", "-port", "two words", "$HOME", "it's"]);
        c.cwd = Some("apps/service".into());
        c.extras.module = Some("apps".into());
        let settings = enabled();
        let binary = go::binary_name(&c);
        prepare_air(tmp.path(), &mut c, &settings).unwrap();
        assert_eq!(c.command, settings.air_path);
        assert_eq!(c.cwd.as_deref(), Some(tmp.path().join("apps/service").as_path()));
        assert_eq!(c.env["PORT"], "8181");
        assert_eq!(c.args[1], format!("./tmp/{binary}"));
        assert!(c.args[3].ends_with("'-tags' 'demo' './cmd/api'"));
        assert_eq!(&c.args[5..], &["--", "'-port'", "'two words'", "'$HOME'", &quote("it's")]);
        let files = run(&["run", "main.go", "util.go", "arg"]);
        assert_eq!(run_parts(&files.args[1..], &go::BuildFlags::default()).unwrap().1, ["arg"]);
    }

    #[test]
    fn module_and_project_configs_take_precedence_over_the_configured_path() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module = root.join("service");
        for dir in [root, &module] {
            std::fs::create_dir_all(dir.join(".config")).unwrap();
        }
        let mut settings = enabled();
        settings.air_config = "my air.toml".into();
        let mut c = run(&["run", ".", "--debug"]);
        c.cwd = Some("service".into());
        for (dir, name) in [
            (module.as_path(), "my air.toml"),
            (root, ".config/air.toml"),
            (root, ".air.toml"),
            (&module, ".config/air.toml"),
            (&module, ".air.toml"),
        ] {
            let path = dir.join(name);
            let target = if dir == root { "./service" } else { "." };
            std::fs::write(&path, format!("[build]\ncmd = 'go build {target}'")).unwrap();
            let mut app = c.clone();
            prepare_air(root, &mut app, &settings).unwrap();
            assert_eq!(app.args, ["-c", &path.to_string_lossy(), "--", "'--debug'"]);
            assert_eq!(app.cwd.as_deref(), Some(dir));
        }
    }

    #[test]
    fn a_project_config_ignores_a_missing_fallback_even_for_build_and_run() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let path = root.join(".air.toml");
        std::fs::write(&path, "[build]\ncmd = 'go build ./service'").unwrap();
        let settings = GoSettings { air_mode: GoAirMode::Auto, air_config: "missing.toml".into(), ..enabled() };
        let mut c = run(&["build", "."]);
        c.extras.params = serde_json::from_value(json!({
            "goKind":"build", "module":"service", "runAfterBuild":"true"
        }))
        .unwrap();
        prepare_air(root, &mut c, &settings).unwrap();
        assert_eq!(c.args, ["-c", &path.to_string_lossy()]);
        assert_eq!(c.cwd.as_deref(), Some(root));
    }

    #[test]
    fn missing_paths_fail_clearly_without_a_project_config() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut settings = enabled();
        let mut c = run(&["run", "."]);
        settings.air_config = "missing.toml".into();
        assert!(prepare_air(root, &mut c, &settings).unwrap_err().message.contains("missing.toml"));
        settings.air_path = "missing-air".into();
        c.extras.params.insert("__airLaunch".into(), "prompt".into());
        assert!(prepare_air(root, &mut c, &settings).unwrap_err().message.contains("missing-air"));
    }

    #[test]
    fn missing_air_and_declining_installation_preserve_the_original_go_command() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join(".air.toml"), "[build]\ncmd = 'go build ./cmd/api'").unwrap();
        let original = run(&["run", "./cmd/api", "-port", "1234"]);
        let mut app = original.clone();
        let mut settings = GoSettings { air_path: "missing-air".into(), ..Default::default() };
        prepare_air(root, &mut app, &settings).unwrap();
        assert_eq!(app, original);
        settings.air_path = enabled().air_path;
        app.extras.params.insert("__airLaunch".into(), "skip".into());
        prepare_air(root, &mut app, &settings).unwrap();
        assert_eq!(app, original);
        prepare_air(root, &mut app, &settings).unwrap();
        assert_eq!(app.command, settings.air_path);
    }

    #[test]
    fn typed_build_keeps_the_directory_and_runs_once_with_program_argv() {
        let tmp = tempfile::tempdir().unwrap();
        let mut c = run(&["build", "-tags=demo", "cmd/api"]);
        c.extras.params = serde_json::from_value(json!({
            "goKind":"build", "scope":"directory", "target":"cmd/api", "module":"backend",
            "runAfterBuild":"true", "outputDir":"my bin", "programArgv":r#"["-p","two words"]"#
        }))
        .unwrap();
        prepare_air(tmp.path(), &mut c, &enabled()).unwrap();
        assert!(go::plan(tmp.path(), &c).unwrap().is_none());
        assert_eq!(c.cwd.as_deref(), Some(tmp.path().join("backend").as_path()));
        assert!(c.args[1].contains("my bin"));
        assert!(c.args[3].contains("cmd/api"));
        assert!(c.args[3].ends_with("'-tags=demo' '.'"));
        assert!(c.args.ends_with(&["--".into(), "'-p'".into(), "'two words'".into()]));
    }
}
