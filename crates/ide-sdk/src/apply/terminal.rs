use super::{conda_env_prefix, configured_maven, flutter_sdk_tool, project_jdk, rust_bin, setting_path, zig_bin};
use crate::{exe, venv_of};
use ide_core::settings::Settings;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

type Env = BTreeMap<String, String>;

fn explicit(env: &Env, name: &str) -> bool {
    env.contains_key(name) || (cfg!(windows) && env.keys().any(|k| k.eq_ignore_ascii_case(name)))
}

fn set_home(env: &mut Env, name: &str, home: &Path) {
    if !explicit(env, name) {
        env.insert(name.into(), home.to_string_lossy().into_owned());
    }
}

/// Add only explicitly selected local installations. An interactive shell may be
/// starting in a subdirectory with its own inherited environment (e.g. direnv).
pub fn apply_terminal_sdks(root: &Path, cwd: &Path, tools: &Path, s: &Settings, shell: &str, env: &mut Env) {
    let name = Path::new(shell).file_stem().unwrap_or_default().to_string_lossy().to_ascii_lowercase();
    if !matches!(
        name.as_str(),
        "sh" | "bash"
            | "zsh"
            | "dash"
            | "ksh"
            | "mksh"
            | "ash"
            | "fish"
            | "csh"
            | "tcsh"
            | "nu"
            | "pwsh"
            | "powershell"
            | "cmd"
    ) || ide_core::wsl::parse(root).is_some()
        || ide_core::wsl::parse(cwd).is_some()
    {
        return;
    }

    let mut dirs = Vec::<PathBuf>::new();
    let mut add = |dir: &Path| {
        if !dirs.iter().any(|d| d == dir) {
            dirs.push(dir.to_owned());
        }
    };
    let langs = &s.languages;
    let local = |target: &str| target == "local" || (target.is_empty() && s.run.default_target.is_empty());
    for path in [
        local(&langs.php.run_target).then_some(&langs.php.interpreter),
        local(&langs.node.run_target).then_some(&langs.node.interpreter),
        Some(&langs.ruby.interpreter),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(file) = setting_path(root, path).filter(|p| p.is_file())
            && let Some(dir) = file.parent()
        {
            add(dir);
        }
    }
    // Venv and conda activation belong exclusively to Python's "Activate virtualenv".
    if langs.python.run_target().is_none()
        && let Some(python) = setting_path(root, &langs.python.interpreter).filter(|p| p.is_file())
        && venv_of(&python).is_none()
        && conda_env_prefix(&python).is_none()
        && let Some(dir) = python.parent()
    {
        add(dir);
    }
    if !langs.java.jdk.trim().is_empty()
        && let Some(jdk) = project_jdk(root, s)
    {
        set_home(env, "JAVA_HOME", &jdk.home);
        add(&jdk.home.join("bin"));
    }
    if let Some(mvn) = setting_path(root, &langs.java.maven.home).and_then(configured_maven)
        && let Some(bin) = mvn.parent()
    {
        add(bin);
        if bin.ends_with("bin")
            && let Some(home) = bin.parent()
        {
            set_home(env, "MAVEN_HOME", home);
        }
    }
    if let Some(go) = setting_path(root, &langs.go.goroot)
        && go.join("bin").join(exe("go")).is_file()
    {
        set_home(env, "GOROOT", &go);
        add(&go.join("bin"));
    }
    if let Some((bin, toolchain)) = rust_bin(root, s)
        && (bin.join(exe("rustc")).is_file() || bin.join(exe("cargo")).is_file())
    {
        add(&bin);
        if let Some(toolchain) = toolchain
            && !explicit(env, "RUSTUP_TOOLCHAIN")
        {
            env.insert("RUSTUP_TOOLCHAIN".into(), toolchain);
        }
    }
    if let Some(bin) = zig_bin(root, s).filter(|bin| bin.join(exe("zig")).is_file()) {
        add(&bin);
    }
    if let Some(flutter) = flutter_sdk_tool(root, s, "flutter").filter(|p| p.is_file())
        && let Some(bin) = flutter.parent()
    {
        add(bin);
    }

    if dirs.is_empty() || explicit(env, "PATH") {
        return;
    }
    if let Some(base) = ide_core::process::host_var_os_in(cwd, "PATH") {
        let inherited = std::env::split_paths(&base).filter(|p| !dirs.contains(p)).collect::<Vec<_>>();
        dirs.extend(inherited);
    }
    if let Some(path) = terminal_path(dirs, tools) {
        env.insert("PATH".into(), path);
    }
}

fn terminal_path(mut dirs: Vec<PathBuf>, tools: &Path) -> Option<String> {
    let mut path = std::env::join_paths(&dirs).ok()?;
    // cmd.exe (including Composer's .bat launcher) stops resolving commands at
    // 8191 characters. The IDE reserves a bin directory for every installable tool.
    if cfg!(windows) && ide_core::process::exceeds_windows_cmd_limit(&path) {
        dirs.retain(|p| !p.starts_with(tools) || p.try_exists().unwrap_or(true));
        path = std::env::join_paths(dirs).ok()?;
    }
    path.into_string().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn file(dir: &Path, name: &str) -> String {
        fs::create_dir_all(dir).unwrap();
        let path = dir.join(name);
        fs::write(&path, "").unwrap();
        path.to_str().unwrap().into()
    }

    #[cfg(windows)]
    #[test]
    fn oversized_path_skips_only_missing_managed_tools() {
        let tmp = tempfile::tempdir().unwrap();
        let tools = tmp.path().join("tools");
        let installed = tools.join("installed/bin");
        fs::create_dir_all(&installed).unwrap();
        let keep = vec![tmp.path().join("user/bin"), installed];
        let mut dirs = keep.clone();
        dirs.extend((0..400).map(|id| tools.join(format!("uninstalled-{id}/bin"))));
        let path = terminal_path(dirs, &tools).unwrap();
        assert!(std::env::split_paths(&path).eq(keep));
    }

    #[test]
    fn shells_use_their_own_selected_php_and_keep_the_inherited_path() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut s = Settings::default();
        let mut first = Env::new();
        let mut second = Env::new();
        let inherited = ide_core::process::host_var_os_in(root, "PATH").unwrap();
        s.languages.php.interpreter = file(&root.join("php 84"), &exe("php"));
        s.languages.node.interpreter = file(&root.join("php 84"), &exe("node"));
        apply_terminal_sdks(root, root, &root.join("tools"), &s, "pwsh.exe", &mut first);
        s.languages.php.interpreter = file(&root.join("php 83"), &exe("php"));
        apply_terminal_sdks(root, root, &root.join("tools"), &s, "/bin/bash", &mut second);
        let mut paths = std::env::split_paths(&first["PATH"]);
        assert_eq!(paths.next().unwrap(), root.join("php 84"));
        assert!(paths.eq(std::env::split_paths(&inherited)));
        assert_eq!(std::env::split_paths(&second["PATH"]).next().unwrap(), root.join("php 83"));
        assert_eq!(ide_core::process::host_var_os_in(root, "PATH").unwrap(), inherited);
    }

    #[test]
    fn combines_toolchains_and_respects_explicit_terminal_variables() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut s = Settings::default();
        s.languages.go.goroot = "go".into();
        s.languages.rust.toolchain = "toolchains/nightly".into();
        s.languages.java.maven.home = "maven".into();
        s.languages.java.jdk = "jdk".into();
        file(&root.join("go/bin"), &exe("go"));
        file(&root.join("toolchains/nightly/bin"), &exe("cargo"));
        file(&root.join("maven/bin"), super::super::MVN);
        file(&root.join("jdk/bin"), &exe("java"));
        fs::write(root.join("jdk/release"), "JAVA_VERSION=\"21.0.1\"\n").unwrap();
        let mut env = Env::new();
        apply_terminal_sdks(root, root, &root.join("tools"), &s, "cmd.exe", &mut env);
        assert_eq!(Path::new(&env["GOROOT"]), root.join("go"));
        assert_eq!(Path::new(&env["MAVEN_HOME"]), root.join("maven"));
        assert!(Path::new(&env["JAVA_HOME"]).ends_with("jdk"));
        assert_eq!(env["RUSTUP_TOOLCHAIN"], "nightly");
        for bin in ["go/bin", "maven/bin", "jdk/bin", "toolchains/nightly/bin"] {
            assert!(std::env::split_paths(&env["PATH"]).any(|p| p.ends_with(bin)));
        }
        let path = if cfg!(windows) { "Path" } else { "PATH" };
        let mut overrides = Env::from([(path.into(), "mine".into()), ("GOROOT".into(), "custom".into())]);
        apply_terminal_sdks(root, root, &root.join("tools"), &s, "zsh", &mut overrides);
        assert_eq!(overrides[path], "mine");
        assert_eq!(overrides["GOROOT"], "custom");
        assert_eq!(overrides.keys().filter(|k| k.eq_ignore_ascii_case("PATH")).count(), 1);
    }

    #[test]
    fn skips_remote_missing_and_virtual_interpreters() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut s = Settings::default();
        let mut env = Env::new();
        s.languages.php.interpreter = file(&root.join("php"), &exe("php"));
        for shell in ["wsl.exe", "docker", "ssh", "tool"] {
            apply_terminal_sdks(root, root, &root.join("tools"), &s, shell, &mut env);
        }
        apply_terminal_sdks(root, Path::new("//wsl.localhost/Ubuntu/home"), &root.join("tools"), &s, "cmd", &mut env);
        s.languages.php.run_target = "container".into();
        s.languages.node.interpreter = "missing/node".into();
        s.languages.python.interpreter = file(&root.join("venv").join(crate::bin_dir()), &exe("python"));
        file(&root.join("venv"), "pyvenv.cfg");
        for activate in [true, false] {
            s.languages.python.activate_virtualenv = activate;
            apply_terminal_sdks(root, root, &root.join("tools"), &s, "fish", &mut env);
        }
        assert!(env.is_empty());
        s.languages.python.interpreter = file(&root.join("standalone"), &exe("python"));
        apply_terminal_sdks(root, root, &root.join("tools"), &s, "fish", &mut env);
        assert_eq!(std::env::split_paths(&env["PATH"]).next().unwrap(), root.join("standalone"));
        assert!(!env.contains_key("VIRTUAL_ENV"));
    }
}
