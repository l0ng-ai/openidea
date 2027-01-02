use super::{
    conda_env_prefix, configured_maven, flutter_sdk_tool, gradle_build_env, gradle_command, maven_build_env,
    project_jdk, rust_bin, setting_path, zig_bin,
};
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

/// The JDK the IDE runs the build in `root` on while the project JDK is Auto, so that `./gradlew` in a
/// terminal runs as it does in the IDE. A `JAVA_HOME` of the terminal settings or the project's own
/// environment (direnv) is a choice already made.
fn build_jdk(root: &Path, cwd: &Path, env: &Env, s: &Settings) -> Option<PathBuf> {
    let chosen = explicit(env, "JAVA_HOME")
        || ide_core::project_env::for_dir(cwd).iter().any(|(name, _)| name.eq_ignore_ascii_case("JAVA_HOME"));
    if chosen {
        return None;
    }
    let has = |names: &[&str]| names.iter().any(|name| root.join(name).is_file());
    let env = if has(&["settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts"]) {
        let command = gradle_command(root, root, s);
        gradle_build_env(root, root, &command.to_string_lossy(), s, None)
    } else if has(&["pom.xml"]) {
        maven_build_env(root, s, crate::java::project_java_version(root))
    } else {
        return None;
    };
    env.get("JAVA_HOME").map(PathBuf::from).filter(|home| home.is_dir())
}

/// Adds the selected local installations, and the JDK the build runs on when none is selected. An
/// interactive shell may be starting in a subdirectory with its own inherited environment (e.g. direnv).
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
    let jdk = if langs.java.jdk.trim().is_empty() {
        build_jdk(root, cwd, env, s)
    } else {
        project_jdk(root, s).map(|j| j.home)
    };
    if let Some(home) = jdk {
        set_home(env, "JAVA_HOME", &home);
        add(&home.join("bin"));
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
    fn auto_project_jdk_gives_shells_the_jdk_of_the_build() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let apply = |s: &Settings, mut env: Env| {
            apply_terminal_sdks(root, root, &root.join("tools"), s, "zsh", &mut env);
            env
        };
        let home = |env: &Env| env.get("JAVA_HOME").map(|home| Path::new(home).file_name().unwrap().to_owned());
        let mut s = Settings::default();
        for (name, version) in [("gradle-jdk", "1.8.0_402"), ("maven-jdk", "17.0.1"), ("project-jdk", "21.0.1")] {
            file(&root.join(name).join("bin"), &exe("java"));
            fs::write(root.join(name).join("release"), format!("JAVA_VERSION=\"{version}\"\n")).unwrap();
        }
        s.languages.java.gradle.jvm = "gradle-jdk".into();
        s.languages.java.maven.runner_jre = "maven-jdk".into();
        assert!(apply(&s, Env::new()).is_empty(), "no build, no JDK");

        file(root, "pom.xml");
        assert_eq!(home(&apply(&s, Env::new())).unwrap(), "maven-jdk");
        file(root, "build.gradle.kts");
        let env = apply(&s, Env::new());
        assert_eq!(home(&env).unwrap(), "gradle-jdk");
        assert_eq!(std::env::split_paths(&env["PATH"]).next().unwrap(), root.join("gradle-jdk/bin"));

        // A JDK the user chose: in the terminal settings, or as the project JDK.
        let own = Env::from([("JAVA_HOME".into(), "/my/jdk".into())]);
        assert_eq!(apply(&s, own.clone()), own);
        s.languages.java.jdk = "project-jdk".into();
        assert_eq!(home(&apply(&s, Env::new())).unwrap(), "project-jdk");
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
