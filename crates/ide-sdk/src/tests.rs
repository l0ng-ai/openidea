use crate::apply::{
    apply_to_run_configs, apply_to_run_configs_in, configure_python_extra_paths, configure_server,
    configure_vue_module_resolution, jdtls_jdk, maven_command, maven_options, project_jdk, python_interpreter,
    python_path_with_roots, ruff_configuration, server_command_paths, server_protocol_overrides, terminal_activation,
    tool_install_environment, tsdk, without_derived, without_derived_in,
};
use crate::python::parse_pip_list;
use crate::{bin_dir, exe, venv_of};
use ide_core::CancellationToken;
use ide_core::settings::Settings;
use ide_language::LanguageServerConfig;
use ide_run::RunConfig;
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

#[test]
fn inspecting_a_registered_sdk_checks_its_kind_and_returns_the_setting_path() {
    use crate::{SdkKind, inspect_sdk};

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    std::fs::create_dir(root.join("bin")).unwrap();
    std::fs::write(root.join("bin").join(exe("go")), "").unwrap();
    std::fs::write(root.join("VERSION"), "go1.24.1\n").unwrap();

    let go = inspect_sdk(SdkKind::Go, root, None).unwrap();
    assert_eq!(&*go.path, root);
    assert_eq!(go.version.as_deref(), Some("1.24.1"));
    assert_eq!(go.source, "added");
    assert!(inspect_sdk(SdkKind::Maven, root, None).is_none());
    assert!(inspect_sdk(SdkKind::Go, Path::new("relative"), None).is_none());
}

fn fake_venv(root: &Path, name: &str) -> std::path::PathBuf {
    let venv = root.join(name);
    std::fs::create_dir_all(venv.join(bin_dir())).unwrap();
    std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\nversion = 3.12.1\n").unwrap();
    let py = venv.join(bin_dir()).join(exe("python"));
    std::fs::write(&py, "").unwrap();
    std::fs::write(venv.join(bin_dir()).join("activate"), "").unwrap();
    py
}

/// A fake conda environment at `rel`: `conda-meta/` and a python executable in conda's
/// layout for this platform (`bin/python` on Unix, `python.exe` at the prefix on Windows).
fn fake_conda_env(root: &Path, rel: &str) -> std::path::PathBuf {
    let env = root.join(rel);
    std::fs::create_dir_all(env.join("conda-meta")).unwrap();
    let py = if cfg!(windows) { env.join(exe("python")) } else { env.join("bin").join(exe("python")) };
    std::fs::create_dir_all(py.parent().unwrap()).unwrap();
    std::fs::write(&py, "").unwrap();
    py
}

/// The folders `conda activate` puts on PATH, in order, for the environment at `env`.
fn conda_path_dirs(env: &Path) -> Vec<std::path::PathBuf> {
    if cfg!(windows) {
        let library = env.join("Library");
        vec![
            env.to_path_buf(),
            library.join("mingw-w64").join("bin"),
            library.join("usr").join("bin"),
            library.join("bin"),
            env.join("Scripts"),
            env.join("bin"),
        ]
    } else {
        vec![env.join("bin")]
    }
}

pub(crate) fn server(name: &str) -> LanguageServerConfig {
    LanguageServerConfig {
        name: name.into(),
        command: name.into(),
        args: vec![],
        env: BTreeMap::new(),
        requires_env: Vec::new(),
        root_markers: vec![],
        require_root_marker: false,
        initialization_options: None,
        settings: None,
        install_hint: None,
        connect: None,
        fallback: false,
        replaces: Vec::new(),
        dynamic_documents: false,
        language_id: None,
        joins: None,
        files: Vec::new(),
        features: Vec::new(),
        code_action_kinds: Vec::new(),
        max_java: None,
        launch_error: None,
        tsserver_project: false,
        tsserver_project_extras: Default::default(),
        resync_on_configuration: false,
        ignored_progress_token_prefixes: vec![],
        display_name: None,
        pinned: None,
    }
}

fn run(kind: &str, command: &str, args: &[&str]) -> RunConfig {
    RunConfig {
        id: format!("{kind}:x"),
        name: "x".into(),
        kind: kind.into(),
        command: command.into(),
        args: args.iter().map(|s| (*s).to_owned()).collect(),
        cwd: None,
        env: BTreeMap::new(),
        detected: true,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    }
}

/// An interpreter executable at `rel` under `root` (resolution skips paths that don't exist).
fn fake_interpreter(root: &Path, rel: &str) -> std::path::PathBuf {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "").unwrap();
    path
}

#[test]
fn project_venv_is_the_default_interpreter() {
    if cfg!(windows) {
        return; // Unix paths and shells
    }
    let tmp = tempfile::tempdir().unwrap();
    let s = Settings::default();
    assert_eq!(python_interpreter(tmp.path(), &s), None);
    let py = fake_venv(tmp.path(), ".venv");
    assert_eq!(python_interpreter(tmp.path(), &s), Some(py.clone()));
    assert_eq!(venv_of(&py), Some(tmp.path().join(".venv")));
    let mut s = Settings::default();
    // A configured interpreter wins over the virtualenv while its executable exists.
    let configured = fake_interpreter(tmp.path(), "opt/py/bin/python3");
    s.languages.python.interpreter = configured.to_string_lossy().into_owned();
    assert_eq!(python_interpreter(tmp.path(), &s).unwrap(), configured);
}

#[test]
#[cfg(unix)]
fn an_interpreter_outside_detection_is_named_like_a_detected_one() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("shop");
    let member = fake_venv(&root.join("backend"), ".venv");
    working_python(&member);
    let sdk = crate::python_interpreter_sdk(&member, Some(&root)).unwrap();
    assert_eq!(
        (sdk.name.as_str(), sdk.version.as_deref(), sdk.source.as_str()),
        ("Python 3.12 (backend)", Some("3.12.1"), "venv")
    );
    let own = fake_venv(&root, ".venv");
    working_python(&own);
    assert_eq!(crate::python_interpreter_sdk(&own, Some(&root)).unwrap().name, "Python 3.12 (shop)");
    // Outside the project the folder name says which one it is.
    let elsewhere = fake_venv(&tmp.path().join("other"), ".venv");
    working_python(&elsewhere);
    assert_eq!(crate::python_interpreter_sdk(&elsewhere, Some(&root)).unwrap().name, "Python 3.12 (.venv)");
}

#[cfg(unix)]
fn working_python(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, "#!/bin/sh\n[ \"$1\" = '-I' ] && [ \"$2\" = '-c' ] || exit 1\necho 3.12.1\n").unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// A fake interpreter that counts each run in `counter`, then runs `body`.
#[cfg(unix)]
fn counting_python(path: &Path, counter: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, format!("#!/bin/sh\necho run >> '{}'\n{body}", counter.display())).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
#[cfg(unix)]
fn a_venvs_interpreter_is_probed_once_while_unchanged() {
    let tmp = tempfile::tempdir().unwrap();
    let python = fake_venv(tmp.path(), ".venv");
    let counter = tmp.path().join("runs");
    counting_python(&python, &counter, "[ \"$1\" = '-I' ] && [ \"$2\" = '-c' ] || exit 1\necho 3.12.1\n");
    let first = crate::python_interpreter_sdk(&python, None).unwrap();
    let second = crate::python_interpreter_sdk(&python, None).unwrap();
    assert_eq!(first.version.as_deref(), Some("3.12.1"));
    assert_eq!(second.version, first.version);
    assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 1);
}

#[test]
#[cfg(unix)]
fn rewriting_an_interpreter_invalidates_its_cached_probe() {
    let tmp = tempfile::tempdir().unwrap();
    let python = tmp.path().join("python");
    let counter = tmp.path().join("runs");
    let strict = "[ \"$1\" = '-I' ] && [ \"$2\" = '-c' ] || exit 1\n";
    counting_python(&python, &counter, &format!("{strict}echo 3.12.1\n"));
    assert_eq!(crate::python_interpreter_sdk(&python, None).unwrap().version.as_deref(), Some("3.12.1"));
    // A longer script changes the file's length fingerprint even if the clock did not move.
    counting_python(&python, &counter, &format!("{strict}echo 3.13.0\n# upgraded\n"));
    assert_eq!(crate::python_interpreter_sdk(&python, None).unwrap().version.as_deref(), Some("3.13.0"));
    assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 2);
}

#[test]
#[cfg(unix)]
fn rewriting_a_venvs_pyvenv_cfg_invalidates_its_cached_probe() {
    let tmp = tempfile::tempdir().unwrap();
    let python = fake_venv(tmp.path(), ".venv");
    let counter = tmp.path().join("runs");
    // Only pyvenv.cfg names the version, so the cached answer follows the file.
    counting_python(&python, &counter, "exit 1\n");
    let first = crate::discover::python_sdk(&python, "venv", None).unwrap();
    assert_eq!(first.version.as_deref(), Some("3.12.1"));
    std::fs::write(tmp.path().join(".venv/pyvenv.cfg"), "version = 3.11.0\n# rebuilt\n").unwrap();
    let second = crate::discover::python_sdk(&python, "venv", None).unwrap();
    assert_eq!(second.version.as_deref(), Some("3.11.0"));
    assert_eq!(std::fs::read_to_string(&counter).unwrap().lines().count(), 2);
}

#[test]
#[cfg(unix)]
fn picked_venv_folders_and_executables_are_validated_without_resolving_symlinks() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().join("base-python");
    working_python(&base);
    for (name, cfg) in [("venv", "version = 3.12.1\n"), (".venv", "uv = 0.9.0\nversion_info = 3.12.1\n")] {
        let python = fake_venv(tmp.path(), name);
        let home = python.parent().unwrap().parent().unwrap();
        std::fs::write(home.join("pyvenv.cfg"), cfg).unwrap();
        std::fs::remove_file(&python).unwrap();
        std::os::unix::fs::symlink(&base, &python).unwrap();
        for picked in [home, python.as_path()] {
            let sdk = crate::python_interpreter_sdk(picked, None).unwrap();
            assert_eq!(&*sdk.path, python.as_path());
            assert_eq!(sdk.source, "venv");
            assert_eq!(sdk.version.as_deref(), Some("3.12.1"));
        }
    }
    assert_eq!(crate::python_interpreter_sdk(&base, None).unwrap().source, "system");
    std::fs::remove_file(&base).unwrap();
    assert!(crate::python_interpreter_sdk(&tmp.path().join(".venv"), None).is_none());
}

#[test]
fn a_real_existing_virtualenv_resolves_from_its_folder_or_platform_executable() {
    let Some(base) = crate::exec::which("python3").or_else(|| crate::exec::which("python")) else { return };
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("existing");
    let status =
        std::process::Command::new(base).args(["-I", "-m", "venv", "--without-pip"]).arg(&home).status().unwrap();
    assert!(status.success());
    let python = home.join(bin_dir()).join(exe("python"));
    for picked in [&home, &python] {
        let sdk = crate::python_interpreter_sdk(picked, None).unwrap();
        assert_eq!(&*sdk.path, python.as_path());
        assert_eq!(&**sdk.home.as_ref().unwrap(), home.as_path());
        assert_eq!(sdk.source, "venv");
        assert!(sdk.name.ends_with("(existing)"));
    }
}

#[test]
#[cfg(unix)]
fn picked_interpreters_must_run_python_code_even_with_valid_venv_metadata() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let python = fake_venv(tmp.path(), "broken");
    // A broken runtime can still answer --version.
    std::fs::write(&python, "#!/bin/sh\n[ \"$1\" = '--version' ] && echo 'Python 3.12.1' && exit 0\nexit 1\n").unwrap();
    std::fs::set_permissions(&python, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(crate::python_interpreter_sdk(&python, None).is_none());
    std::fs::write(&python, "#!/bin/sh\necho not-python\n").unwrap();
    assert!(crate::python_interpreter_sdk(&python, None).is_none());
    std::fs::remove_file(&python).unwrap();
    assert!(crate::python_interpreter_sdk(&python, None).is_none());
    assert!(crate::python_interpreter_sdk(tmp.path(), None).is_none());
}

fn extra_paths(cfg: &LanguageServerConfig, section: &str) -> Vec<String> {
    serde_json::to_value(cfg.initialization_options.as_ref().unwrap())
        .unwrap()
        .pointer(&format!("/settings/{section}/analysis/extraPaths"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
        .unwrap_or_default()
}

fn joined_path(paths: &[&Path]) -> String {
    std::env::join_paths(paths).unwrap().to_string_lossy().into_owned()
}

#[test]
fn basedpyright_gets_dependency_roots_as_extra_paths() {
    let mut cfg = server("basedpyright");
    let roots = [Path::new("B:/proj/dep").to_path_buf(), Path::new("/home/me/lib").to_path_buf()];
    configure_python_extra_paths(&mut cfg, &roots);
    assert_eq!(
        extra_paths(&cfg, "basedpyright"),
        roots.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>()
    );
}

#[test]
fn pyright_gets_dependency_roots_in_the_python_section() {
    let mut cfg = server("pyright");
    configure_python_extra_paths(&mut cfg, &[Path::new("/deps/lib").to_path_buf()]);
    assert_eq!(extra_paths(&cfg, "python"), vec!["/deps/lib"]);
    assert!(extra_paths(&cfg, "basedpyright").is_empty(), "pyright does not use the basedpyright section");
}

#[test]
fn ty_and_pyrefly_get_dependency_roots_on_pythonpath() {
    let roots = [Path::new("/deps/first").to_path_buf(), Path::new("/deps/second").to_path_buf()];
    let expected = joined_path(&[Path::new("/deps/first"), Path::new("/deps/second")]);
    for name in ["ty", "pyrefly"] {
        let mut cfg = server(name);
        // An empty configured value keeps the test independent of the test process's own
        // PYTHONPATH while still emitting the roots alone.
        cfg.env.insert("PYTHONPATH".into(), String::new());
        configure_python_extra_paths(&mut cfg, &roots);
        assert_eq!(cfg.env.get("PYTHONPATH"), Some(&expected));
        assert!(cfg.initialization_options.is_none(), "{name} has no analysis.extraPaths");
    }
}

#[test]
fn pythonpath_roots_keep_existing_paths_and_deduplicate() {
    let existing = joined_path(&[Path::new("/existing/a"), Path::new("/deps/first"), Path::new("/existing/b")]);
    let roots = [
        Path::new("/deps/first").to_path_buf(),
        Path::new("/deps/second").to_path_buf(),
        Path::new("/deps/first").to_path_buf(),
    ];
    let expected = joined_path(&[
        Path::new("/deps/first"),
        Path::new("/deps/second"),
        Path::new("/existing/a"),
        Path::new("/existing/b"),
    ]);
    for name in ["ty", "pyrefly"] {
        let mut cfg = server(name);
        cfg.env.insert("PYTHONPATH".into(), existing.clone());
        configure_python_extra_paths(&mut cfg, &roots);
        assert_eq!(cfg.env.get("PYTHONPATH"), Some(&expected));
    }
}

#[test]
fn inherited_pythonpath_follows_dependency_roots() {
    let roots = [Path::new("/deps/first").to_path_buf(), Path::new("/deps/second").to_path_buf()];
    let inherited =
        std::env::join_paths([Path::new("/inherited/a"), Path::new("/deps/second"), Path::new("/inherited/b")])
            .unwrap();
    let expected = joined_path(&[
        Path::new("/deps/first"),
        Path::new("/deps/second"),
        Path::new("/inherited/a"),
        Path::new("/inherited/b"),
    ]);
    assert_eq!(python_path_with_roots(&roots, Some(inherited.clone())), Some(expected));
    assert_eq!(
        python_path_with_roots(&roots, None),
        Some(joined_path(&[Path::new("/deps/first"), Path::new("/deps/second")]))
    );
    assert_eq!(python_path_with_roots(&[], None), None);
    assert_eq!(python_path_with_roots(&[], Some(inherited)), None);
}

#[test]
fn pythonpath_roots_with_the_list_separator_are_skipped() {
    let sep = if cfg!(windows) { ';' } else { ':' };
    let bad = format!("/deps/bad{sep}name");
    let roots = [Path::new(&bad).to_path_buf(), Path::new("/deps/good").to_path_buf()];
    let expected = joined_path(&[Path::new("/deps/good")]);
    for name in ["ty", "pyrefly"] {
        let mut cfg = server(name);
        cfg.env.insert("PYTHONPATH".into(), String::new());
        configure_python_extra_paths(&mut cfg, &roots);
        assert_eq!(cfg.env.get("PYTHONPATH"), Some(&expected));
    }
    let mut only_bad = server("ty");
    configure_python_extra_paths(&mut only_bad, &[Path::new(&bad).to_path_buf()]);
    assert!(!only_bad.env.contains_key("PYTHONPATH"));
}

#[test]
fn dependency_extra_paths_keep_existing_paths_and_deduplicate() {
    let mut cfg = server("basedpyright");
    cfg.initialization_options = Some(
        toml::Value::try_from(serde_json::json!({
            "settings": { "basedpyright": { "analysis": { "extraPaths": ["/user/stubs", "/deps/lib", 7] } } }
        }))
        .unwrap(),
    );
    // `7` is a non-string: it is dropped, the two string paths are kept first, and the
    // duplicate dependency is not appended again.
    configure_python_extra_paths(
        &mut cfg,
        &[Path::new("/deps/lib").to_path_buf(), Path::new("/new/dep").to_path_buf()],
    );
    assert_eq!(extra_paths(&cfg, "basedpyright"), vec!["/user/stubs", "/deps/lib", "/new/dep"]);
}

#[test]
fn dependency_extra_paths_replace_a_malformed_settings_section() {
    let mut cfg = server("basedpyright");
    cfg.initialization_options =
        Some(toml::Value::try_from(serde_json::json!({ "settings": { "basedpyright": "strict" } })).unwrap());
    configure_python_extra_paths(&mut cfg, &[Path::new("/deps/lib").to_path_buf()]);
    assert_eq!(extra_paths(&cfg, "basedpyright"), vec!["/deps/lib"]);
}

#[test]
fn non_python_servers_and_empty_roots_are_untouched() {
    let roots = [Path::new("/deps/lib").to_path_buf()];
    let mut ruff = server("ruff");
    configure_python_extra_paths(&mut ruff, &roots);
    assert!(ruff.initialization_options.is_none());
    assert!(!ruff.env.contains_key("PYTHONPATH"));

    let mut pylsp = server("pylsp");
    configure_python_extra_paths(&mut pylsp, &roots);
    assert!(pylsp.initialization_options.is_none());
    assert!(!pylsp.env.contains_key("PYTHONPATH"));

    for name in ["ty", "pyrefly"] {
        let mut checker = server(name);
        configure_python_extra_paths(&mut checker, &[]);
        assert!(checker.initialization_options.is_none());
        assert!(!checker.env.contains_key("PYTHONPATH"));
    }

    for name in ["basedpyright", "pyright"] {
        let mut checker = server(name);
        configure_python_extra_paths(&mut checker, &roots);
        assert!(!checker.env.contains_key("PYTHONPATH"));
        let section = if name == "pyright" { "python" } else { "basedpyright" };
        assert_eq!(extra_paths(&checker, section), vec!["/deps/lib"]);
    }

    let mut pyright = server("pyright");
    configure_python_extra_paths(&mut pyright, &[]);
    assert!(pyright.initialization_options.is_none());
}

#[test]
fn pyright_gets_python_path_and_venv_env() {
    let tmp = tempfile::tempdir().unwrap();
    let py = fake_venv(tmp.path(), ".venv");
    let mut cfg = server("basedpyright");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &Settings::default());
    let opts = serde_json::to_value(cfg.initialization_options.unwrap()).unwrap();
    assert_eq!(opts["python"]["pythonPath"], py.to_string_lossy().as_ref());
    assert_eq!(cfg.env["VIRTUAL_ENV"], tmp.path().join(".venv").to_string_lossy());
    assert!(cfg.env["PATH"].starts_with(&*tmp.path().join(".venv").join(bin_dir()).to_string_lossy()));
    assert!(!cfg.env.contains_key("CONDA_PREFIX"));
    assert!(!cfg.env.contains_key("CONDA_DEFAULT_ENV"));
}

#[test]
fn conda_interpreter_environment_reaches_python_language_servers() {
    let tmp = tempfile::tempdir().unwrap();
    let python = fake_conda_env(tmp.path(), "miniforge3/envs/ds");
    let env = tmp.path().join("miniforge3/envs/ds");
    let mut s = Settings::default();
    s.languages.python.interpreter = python.to_string_lossy().into_owned();
    for name in ["ty", "pyrefly", "ruff", "basedpyright"] {
        let mut cfg = server(name);
        configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
        if name == "basedpyright" {
            let opts = serde_json::to_value(cfg.initialization_options.take().unwrap()).unwrap();
            assert_eq!(opts["python"]["pythonPath"], python.to_string_lossy().as_ref());
        }
        assert_eq!(cfg.env["CONDA_PREFIX"], env.to_string_lossy(), "{name}");
        assert_eq!(cfg.env["CONDA_DEFAULT_ENV"], "ds", "{name}");
        assert!(!cfg.env.contains_key("VIRTUAL_ENV"), "{name}");
        let path: Vec<_> = std::env::split_paths(&cfg.env["PATH"]).collect();
        let expected = conda_path_dirs(&env);
        assert_eq!(&path[..expected.len()], expected.as_slice(), "{name}: PATH");
    }
}

#[test]
fn conda_base_interpreter_is_named_base_for_python_servers() {
    let tmp = tempfile::tempdir().unwrap();
    let python = fake_conda_env(tmp.path(), "miniforge3");
    let base = tmp.path().join("miniforge3");
    std::fs::create_dir_all(base.join("condabin")).unwrap();
    let mut s = Settings::default();
    s.languages.python.interpreter = python.to_string_lossy().into_owned();
    let mut cfg = server("ty");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(cfg.env["CONDA_PREFIX"], base.to_string_lossy());
    assert_eq!(cfg.env["CONDA_DEFAULT_ENV"], "base");
    let path: Vec<_> = std::env::split_paths(&cfg.env["PATH"]).collect();
    assert_eq!(path.first(), conda_path_dirs(&base).first());
}

#[test]
fn language_server_env_settings_win_over_the_derived_conda_environment() {
    use ide_core::settings::LanguageServerSettings;
    let tmp = tempfile::tempdir().unwrap();
    let python = fake_conda_env(tmp.path(), "miniforge3/envs/ds");
    let mut s = Settings::default();
    s.languages.python.interpreter = python.to_string_lossy().into_owned();
    s.language_servers.insert(
        "ty".into(),
        LanguageServerSettings {
            env: BTreeMap::from([("CONDA_DEFAULT_ENV".into(), "mine".into()), ("PATH".into(), "/custom".into())]),
            ..Default::default()
        },
    );
    let mut cfg = server("ty");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    server_protocol_overrides(&mut cfg, &s);
    assert_eq!(cfg.env["CONDA_PREFIX"], tmp.path().join("miniforge3/envs/ds").to_string_lossy());
    assert_eq!(cfg.env["CONDA_DEFAULT_ENV"], "mine");
    assert_eq!(cfg.env["PATH"], "/custom");
}

#[test]
fn djlsp_reads_django_from_the_project_environment() {
    let tmp = tempfile::tempdir().unwrap();
    let python = fake_venv(tmp.path(), "venvs/web");
    let mut s = Settings::default();
    s.languages.python.interpreter = python.to_string_lossy().into_owned();
    let mut cfg = server("djlsp");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    let opts = serde_json::to_value(cfg.initialization_options.unwrap()).unwrap();
    assert_eq!(opts["env_directories"], serde_json::json!([tmp.path().join("venvs/web").to_string_lossy()]));
}

#[test]
fn a_run_target_interpreter_hides_local_pythons() {
    let tmp = tempfile::tempdir().unwrap();
    fake_venv(tmp.path(), ".venv");
    let mut s = Settings::default();
    s.languages.python.interpreter = "target:web".into();
    assert_eq!(python_interpreter(tmp.path(), &s), None, "the project virtualenv is not the interpreter");
    assert_eq!(terminal_activation(tmp.path(), &s, "bash"), None);
    assert!(!tool_install_environment(tmp.path(), &s).commands.contains_key("python"));
    let mut cfg = server("basedpyright");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    let opts = cfg.initialization_options.map(|o| serde_json::to_value(o).unwrap());
    assert!(opts.and_then(|o| o.pointer("/python/pythonPath").cloned()).is_none());
    assert!(!cfg.env.contains_key("VIRTUAL_ENV"));
    assert!(!cfg.env.contains_key("CONDA_PREFIX"));
    assert!(!cfg.env.contains_key("CONDA_DEFAULT_ENV"));
}

#[test]
fn python_configurations_run_on_the_interpreters_target() {
    let tmp = tempfile::tempdir().unwrap();
    fake_venv(tmp.path(), ".venv");
    let mut s = Settings::default();
    s.languages.python.interpreter = "target:web".into();
    s.run.default_target = "box".into();
    let mut own = run("python", "python3", &["main.py"]);
    own.extras.target = Some(String::new());
    let mut configs = vec![
        run("python", "python3", &["manage.py", "runserver"]),
        run("pytest", "python3", &["-m", "pytest"]),
        run("npm", "npm", &["run", "dev"]),
        own,
    ];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    assert_eq!(configs[0].extras.target.as_deref(), Some("web"));
    assert_eq!(configs[0].command, "python3", "the container resolves the interpreter");
    assert!(!configs[0].env.contains_key("VIRTUAL_ENV"));
    assert_eq!(configs[1].extras.target.as_deref(), Some("web"));
    assert_eq!(configs[2].extras.target.as_deref(), Some("box"), "other languages keep the default target");
    assert_eq!(configs[3].extras.target.as_deref(), Some(""), "a configuration's own choice wins");
    let derived = without_derived(&configs[0], tmp.path(), &s);
    assert_eq!(derived.extras.target, None, "the target is derived from the interpreter");
}

/// A folder whose Maven runs don't get this machine's options: on CI `MAVEN_OPTS` names a local repository.
pub(crate) fn folder_without_maven_options() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    ide_core::project_env::set(tmp.path(), vec![("MAVEN_OPTS".into(), None), ("MAVEN_ARGS".into(), None)]);
    // With a wrapper the settings of this machine's `mvn` don't count.
    std::fs::write(tmp.path().join("mvnw"), "").unwrap();
    tmp
}

#[test]
fn jdtls_vm_args() {
    let tmp = folder_without_maven_options();
    let mut s = Settings::default();
    s.languages.java.jdtls_vm_args = " -Xmx2g  -javaagent:/opt/lombok.jar ".into();
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(cfg.args, ["--jvm-arg=-Xmx2g", "--jvm-arg=-javaagent:/opt/lombok.jar"]);
}

#[test]
fn jdtls_honors_the_configured_maven_local_repository() {
    let tmp = folder_without_maven_options();
    let repo = tmp.path().join("m2-repo");
    let mut s = Settings::default();
    s.languages.java.maven.local_repository = repo.to_string_lossy().into_owned();
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(cfg.args, [format!("--jvm-arg=-Dmaven.repo.local={}", repo.to_string_lossy())]);
    // A `-Dmaven.repo.local` the user put in their own jdtls VM options wins.
    s.languages.java.jdtls_vm_args = "-Xmx2g -Dmaven.repo.local=/user/repo".into();
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(cfg.args, ["--jvm-arg=-Xmx2g", "--jvm-arg=-Dmaven.repo.local=/user/repo"]);
    // Unset: jdtls keeps m2e's own default (no arg at all).
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &Settings::default());
    assert!(cfg.args.iter().all(|a| !a.contains("maven.repo.local")));
}

#[test]
fn java_analyzer_gets_the_project_jdk_and_maven_local_repository() {
    let tmp = folder_without_maven_options();
    let configured = |s: &Settings| {
        let mut cfg = server("java-analyzer");
        configure_server(&mut cfg, tmp.path(), tmp.path(), s);
        server_protocol_overrides(&mut cfg, s);
        cfg.initialization_options.map(|v| serde_json::to_value(v).unwrap())
    };
    // Unset: the server discovers both itself.
    assert_eq!(configured(&Settings::default()), None);
    let jdk = tmp.path().join("jdk17");
    fake_jdk(&jdk);
    let repo = tmp.path().join("m2-repo");
    let mut s = Settings::default();
    s.languages.java.jdk = jdk.to_string_lossy().into_owned();
    s.languages.java.maven.local_repository = repo.to_string_lossy().into_owned();
    let options = configured(&s).unwrap();
    assert_eq!(options["jdkHome"], ide_core::canonicalize(&jdk).unwrap().to_string_lossy().as_ref());
    assert_eq!(options["maven"]["localRepository"], repo.to_string_lossy().as_ref());
    // A `jdkHome` in the server's own settings wins.
    s.language_servers.insert(
        "java-analyzer".into(),
        ide_core::settings::LanguageServerSettings {
            initialization_options: Some(serde_json::json!({ "jdkHome": "/opt/jdk21" })),
            ..Default::default()
        },
    );
    let options = configured(&s).unwrap();
    assert_eq!(options["jdkHome"], "/opt/jdk21");
    assert_eq!(options["maven"]["localRepository"], repo.to_string_lossy().as_ref());
}

#[test]
fn java_analyzer_settings_that_are_no_object_stay_as_they_are() {
    let mut cfg = server("java-analyzer");
    cfg.settings = Some(serde_json::json!([]));
    crate::apply::configure_java_analyzer_exclusions(&mut cfg, vec!["/copies".into()]);
    assert_eq!(cfg.settings, Some(serde_json::json!([])));
}

#[test]
fn java_analyzer_gets_the_java_hard_wrap_unless_its_own_options_name_one() {
    let configured = |name: &str, own: Option<serde_json::Value>, init: Option<serde_json::Value>, columns| {
        let mut s = Settings::default();
        let own = ide_core::settings::LanguageServerSettings {
            settings: own,
            initialization_options: init,
            ..Default::default()
        };
        s.language_servers.insert(name.into(), own);
        let mut cfg = server(name);
        server_protocol_overrides(&mut cfg, &s);
        crate::apply::configure_java_analyzer_hard_wrap(&mut cfg, columns);
        cfg.settings
    };
    let sent = |columns: u32| Some(serde_json::json!({ "format": { "max_line_length": columns } }));
    assert_eq!(configured("java-analyzer", None, None, Some(100)), sent(100));
    assert_eq!(configured("java-analyzer", None, None, None), None);
    assert_eq!(configured("jdtls", None, None, Some(100)), None);
    // A width in the server's own settings or initialization options wins; its other options stay.
    assert_eq!(configured("java-analyzer", sent(140), None, Some(100)), sent(140));
    assert_eq!(configured("java-analyzer", None, sent(140), Some(100)), None);
    let upper = Some(serde_json::json!({ "format": { " MAX_LINE_LENGTH ": 140 } }));
    assert_eq!(configured("java-analyzer", upper.clone(), None, Some(100)), upper);
    assert_eq!(
        configured("java-analyzer", Some(serde_json::json!({ "format": { "indent_size": 2 } })), None, Some(100)),
        Some(serde_json::json!({ "format": { "indent_size": 2, "max_line_length": 100 } }))
    );
    assert_eq!(configured("java-analyzer", Some(serde_json::json!([])), None, Some(100)), Some(serde_json::json!([])));
}

#[test]
fn java_analyzer_gets_a_project_encoding_other_than_utf8() {
    let tmp = folder_without_maven_options();
    let configured = |s: &Settings| {
        let mut cfg = server("java-analyzer");
        configure_server(&mut cfg, tmp.path(), tmp.path(), s);
        server_protocol_overrides(&mut cfg, s);
        cfg
    };
    let mut s = Settings::default();
    for utf8 in ["utf-8", "UTF-8", "utf8", ""] {
        s.editor.encodings.project = utf8.into();
        assert_eq!(configured(&s).initialization_options, None, "{utf8:?}");
    }
    // Only the project encoding counts: the other two are for files outside it and `.properties`.
    s.editor.encodings.global = "gbk".into();
    s.editor.encodings.properties = "gbk".into();
    assert_eq!(configured(&s).initialization_options, None);
    for (project, sent) in [
        (" GBK ", "gbk"),
        ("gb18030", "gb18030"),
        ("shift_jis", "shift_jis"),
        ("big5", "big5"),
        ("windows-1252", "windows-1252"),
    ] {
        s.editor.encodings.project = project.into();
        let options = serde_json::to_value(configured(&s).initialization_options).unwrap();
        assert_eq!(options, serde_json::json!({ "encoding": sent }));
    }
    // An `encoding` in the server's own settings wins.
    s.language_servers.insert(
        "java-analyzer".into(),
        ide_core::settings::LanguageServerSettings {
            initialization_options: Some(serde_json::json!({ "encoding": "EUC-KR" })),
            ..Default::default()
        },
    );
    let options = serde_json::to_value(configured(&s).initialization_options).unwrap();
    assert_eq!(options, serde_json::json!({ "encoding": "EUC-KR" }));
}

#[test]
fn jdtls_m2e_gets_effective_settings_with_local_repository() {
    fn user_settings(cfg: &LanguageServerConfig) -> Option<std::path::PathBuf> {
        let opts = serde_json::to_value(cfg.initialization_options.clone()?).ok()?;
        opts.pointer("/settings/java/configuration/maven/userSettings")?.as_str().map(std::path::PathBuf::from)
    }

    // Configured repository, no user settings: a derived file is passed (#1739).
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("m2-repo");
    let mut s = Settings::default();
    s.languages.java.maven.local_repository = repo.to_string_lossy().into_owned();
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    let derived = tmp.path().join(".openidea").join("maven-settings.xml");
    assert_eq!(user_settings(&cfg), Some(derived.clone()));
    let text = std::fs::read_to_string(&derived).unwrap();
    assert!(text.contains(&format!("<localRepository>{}</localRepository>", repo.to_string_lossy())));
    // Stable across runs (no rewrite churn).
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(user_settings(&cfg), Some(derived.clone()));

    // User settings without `<localRepository>`: the derived copy keeps the
    // user's mirrors and gains the configured repository.
    let settings = tmp.path().join("mine.xml");
    std::fs::write(&settings, "<settings><mirrors><mirror><id>m</id></mirror></mirrors></settings>").unwrap();
    s.languages.java.maven.user_settings = settings.to_string_lossy().into_owned();
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(user_settings(&cfg), Some(derived.clone()));
    let text = std::fs::read_to_string(&derived).unwrap();
    assert!(text.contains("<mirror><id>m</id></mirror>"));
    assert!(text.contains(&format!("<localRepository>{}</localRepository>", repo.to_string_lossy())));

    // User settings already naming the configured repository: passed through untouched.
    let own = format!("<settings><localRepository>{}</localRepository></settings>", repo.to_string_lossy());
    std::fs::write(&settings, &own).unwrap();
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(user_settings(&cfg), Some(settings.clone()));

    // Another repository: the configured one wins, as `-Dmaven.repo.local` does for `mvn`.
    std::fs::write(&settings, "<settings>\n  <localRepository>/user/repo</localRepository><mirrors/></settings>")
        .unwrap();
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(user_settings(&cfg), Some(derived.clone()));
    let text = std::fs::read_to_string(&derived).unwrap();
    assert!(text.contains("<mirrors/>") && !text.contains("/user/repo"), "{text}");
    assert_eq!(text.matches("<localRepository>").count(), 1, "{text}");

    // Settings user settings unset: the configured repository has no settings file
    // replacing `~/.m2/settings.xml` without its mirrors.
    let home = tmp.path().join("home");
    std::fs::create_dir_all(home.join(".m2")).unwrap();
    std::fs::write(
        home.join(".m2/settings.xml"),
        "<settings><mirrors><mirror><id>corp</id></mirror></mirrors></settings>",
    )
    .unwrap();
    let mut only_repo = Settings::default();
    only_repo.languages.java.maven.local_repository = repo.to_string_lossy().into_owned();
    let file = crate::apply::maven_user_settings_for_m2e_in(tmp.path(), &only_repo, &home).unwrap();
    let text = std::fs::read_to_string(file).unwrap();
    assert!(text.contains("<mirror><id>corp</id></mirror>"), "{text}");
    assert!(text.contains(&format!("<localRepository>{}</localRepository>", repo.to_string_lossy())));
    // Neither a local repository nor user settings: `~/.m2/settings.xml` is m2e's own default.
    assert_eq!(crate::apply::maven_user_settings_for_m2e_in(tmp.path(), &Settings::default(), &home), None);

    // Neither configured: no userSettings at all.
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &Settings::default());
    assert_eq!(user_settings(&cfg), None);
}

#[test]
fn maven_settings_expand_environment_variables_for_java_servers() {
    let tmp = folder_without_maven_options();
    let root = tmp.path();
    std::fs::write(
        root.join("settings.xml"),
        "<settings><localRepository>${env.CARGO_MANIFEST_DIR}/cache</localRepository></settings>",
    )
    .unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.user_settings = "settings.xml".into();
    let repo = concat!(env!("CARGO_MANIFEST_DIR"), "/cache");
    let mut analyzer = server("java-analyzer");
    configure_server(&mut analyzer, root, root, &s);
    let options = serde_json::to_value(analyzer.initialization_options).unwrap();
    assert_eq!(options["maven"]["localRepository"], repo);
    let mut jdtls = server("jdtls");
    configure_server(&mut jdtls, root, root, &s);
    assert!(jdtls.args.contains(&format!("--jvm-arg=-Dmaven.repo.local={repo}")));
}

#[test]
fn the_repository_named_in_maven_options_reaches_libraries_and_java_servers() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(root.join(".mvn")).unwrap();
    std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
    std::fs::write(root.join("settings.xml"), "<settings><localRepository>/s</localRepository><mirrors/></settings>")
        .unwrap();
    let repo = tmp.path().join("repo");
    let option = format!("-Dmaven.repo.local={}", repo.display());
    let mut s = Settings::default();
    s.languages.java.maven.user_settings = "settings.xml".into();
    let configured = |name: &str, s: &Settings| {
        let mut cfg = server(name);
        configure_server(&mut cfg, &root, &root, s);
        crate::maven_profiles::configure_jdtls(&mut cfg, &root, s, &[], &tmp.path().join("cache"));
        cfg
    };
    let m2e_settings = |cfg: &LanguageServerConfig| {
        let file = cfg.settings.as_ref()?.pointer("/java/configuration/maven/userSettings")?.as_str()?;
        Some(std::fs::read_to_string(file).unwrap())
    };

    let project_env = |value: Option<&str>| {
        ide_core::project_env::set(
            &root,
            vec![("MAVEN_OPTS".into(), value.map(Into::into)), ("MAVEN_ARGS".into(), None)],
        );
    };
    project_env(None);
    assert_eq!(m2e_settings(&configured("jdtls", &s)), None);
    let options = crate::apply::maven_options(&root, &s);
    for source in ["maven.config", "jvm.config", "MAVEN_OPTS"] {
        match source {
            "MAVEN_OPTS" => project_env(Some(&option)),
            file => std::fs::write(root.join(".mvn").join(file), &option).unwrap(),
        }
        assert_eq!(crate::apply::maven_local_repository(&root, &s), Some(repo.clone()), "{source}");
        let analyzer = serde_json::to_value(configured("java-analyzer", &s).initialization_options).unwrap();
        assert_eq!(analyzer["maven"]["localRepository"], repo.to_string_lossy().as_ref(), "{source}");
        let jdtls = configured("jdtls", &s);
        assert_eq!(jdtls.args, [format!("--jvm-arg={option}")], "{source}");
        let text = m2e_settings(&jdtls).unwrap();
        assert!(text.contains(&format!("<localRepository>{}</localRepository><mirrors/>", repo.display())), "{text}");
        assert!(!root.join(".openidea").exists(), "the copy of the settings stays out of the project");
        // Maven reads the option itself.
        assert_eq!(crate::apply::maven_options(&root, &s), options, "{source}");

        // Settings win.
        let mut own = s.clone();
        own.languages.java.maven.local_repository = "own".into();
        assert_eq!(crate::apply::maven_local_repository(&root, &own), Some(root.join("own")), "{source}");

        // Gradle reads none of them.
        std::fs::rename(root.join("pom.xml"), root.join("build.gradle")).unwrap();
        assert_eq!(crate::apply::maven_local_repository(&root, &s), Some("/s".into()), "{source}");
        std::fs::rename(root.join("build.gradle"), root.join("pom.xml")).unwrap();

        project_env(None);
        let _ = std::fs::remove_file(root.join(".mvn").join(source));
    }
    assert_eq!(m2e_settings(&configured("jdtls", &s)), None);
    ide_core::project_env::remove(&root);
}

#[test]
fn maven_config_settings_name_the_local_repository_and_jdtls_user_settings() {
    fn user_settings(cfg: &LanguageServerConfig) -> Option<std::path::PathBuf> {
        let opts = serde_json::to_value(cfg.initialization_options.clone()?).ok()?;
        opts.pointer("/settings/java/configuration/maven/userSettings")?.as_str().map(std::path::PathBuf::from)
    }
    let tmp = folder_without_maven_options();
    let root = tmp.path();
    let module = root.join("app");
    std::fs::create_dir_all(root.join(".mvn")).unwrap();
    std::fs::create_dir_all(&module).unwrap();
    let shared = root.join(".mvn/settings.xml");
    let repo = root.join("shared-repo");
    std::fs::write(
        &shared,
        format!(
            "<settings><localRepository>{}</localRepository><mirrors><mirror><id>corp</id></mirror></mirrors></settings>",
            repo.to_string_lossy()
        ),
    )
    .unwrap();
    let with_config = |text: &str| std::fs::write(root.join(".mvn/maven.config"), text).unwrap();
    let s = Settings::default();

    // Nothing in Settings › Maven: the build's `-s` settings decide, as for `mvn`.
    with_config("-B\n--settings=.mvn/settings.xml\n");
    assert_eq!(crate::apply::maven_local_repository(root, &s), Some(repo.clone()));
    // A module folder opened on its own reads the `.mvn` of its build.
    assert_eq!(crate::apply::maven_local_repository(&module, &s), Some(repo.clone()));
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, root, root, &s);
    assert_eq!(user_settings(&cfg), Some(shared.clone()));
    assert_eq!(cfg.args, [format!("--jvm-arg=-Dmaven.repo.local={}", repo.to_string_lossy())]);
    let mut cfg = server("java-analyzer");
    configure_server(&mut cfg, root, root, &s);
    server_protocol_overrides(&mut cfg, &s);
    let options = serde_json::to_value(cfg.initialization_options).unwrap();
    assert_eq!(options["maven"]["localRepository"], repo.to_string_lossy().as_ref());

    // A configured local repository wins; m2e's derived copy keeps the build's mirrors.
    let mut own_repo = Settings::default();
    let other = root.join("other-repo");
    own_repo.languages.java.maven.local_repository = other.to_string_lossy().into_owned();
    assert_eq!(crate::apply::maven_local_repository(root, &own_repo), Some(other.clone()));
    let file = crate::apply::maven_user_settings_for_m2e_in(root, &own_repo, &root.join("home")).unwrap();
    let text = std::fs::read_to_string(file).unwrap();
    assert!(text.contains("<mirror><id>corp</id></mirror>"), "{text}");
    assert!(text.contains(&format!("<localRepository>{}</localRepository>", other.to_string_lossy())), "{text}");

    // Configured user settings win over the build's. Without their own `<localRepository>`, Maven
    // reads no other user settings: `~/.m2/repository`, not `~/.m2/settings.xml`'s.
    let default_repo = crate::home_dir().unwrap().join(".m2").join("repository");
    let mine = root.join("mine.xml");
    std::fs::write(&mine, "<settings/>").unwrap();
    let mut own_settings = Settings::default();
    own_settings.languages.java.maven.user_settings = mine.to_string_lossy().into_owned();
    assert_eq!(crate::apply::maven_local_repository(root, &own_settings), Some(default_repo.clone()));
    let mut cfg = server("jdtls");
    configure_server(&mut cfg, root, root, &own_settings);
    assert_eq!(user_settings(&cfg), Some(mine));

    // The same for the build's `-s` settings.
    std::fs::write(root.join(".mvn/mirrors.xml"), "<settings><mirrors/></settings>").unwrap();
    with_config("-s .mvn/mirrors.xml\n");
    assert_eq!(crate::apply::maven_local_repository(root, &s), Some(default_repo));

    // A missing file and global settings leave Maven's default.
    for config in ["-s missing.xml\n", "-gs .mvn/settings.xml\n--global-settings=.mvn/settings.xml\n"] {
        with_config(config);
        assert_eq!(crate::apply::maven_local_repository(root, &s), None, "{config}");
        let mut cfg = server("jdtls");
        configure_server(&mut cfg, root, root, &s);
        assert_eq!(user_settings(&cfg), None, "{config}");
        assert!(cfg.args.is_empty(), "{config}");
    }
}

#[test]
fn local_repository_goes_into_every_shape_of_settings_xml() {
    use crate::apply::with_local_repository;
    let element = "<localRepository>/r&amp;d</localRepository>";
    for (text, expected) in [
        ("<settings>\n</settings>", format!("<settings>{element}\n</settings>")),
        ("<settings><localRepository>/old</localRepository></settings>", format!("<settings>{element}</settings>")),
        ("<settings xmlns=\"x\" />\n", format!("<settings xmlns=\"x\">{element}</settings>\n")),
        ("<settings><localRepository /></settings>", format!("<settings>{element}</settings>")),
        (
            "<settings xmlns=\"x\"><!-- <localRepository>/c</localRepository> --></settings>",
            format!("<settings xmlns=\"x\">{element}<!-- <localRepository>/c</localRepository> --></settings>"),
        ),
        (
            "<?xml version=\"1.0\"?>\n<!-- <settings> --><settings>\n  <localRepository>\n    /old\n  </localRepository>\n</settings>",
            format!("<?xml version=\"1.0\"?>\n<!-- <settings> --><settings>\n  {element}\n</settings>"),
        ),
    ] {
        assert_eq!(with_local_repository(text, "/r&d").as_deref(), Some(expected.as_str()), "{text}");
    }
    assert_eq!(with_local_repository("", "/r"), None);
}

#[test]
fn jdtls_m2e_reads_the_global_settings_of_the_maven_home() {
    fn global_settings(cfg: &LanguageServerConfig) -> Option<String> {
        let opts = serde_json::to_value(cfg.initialization_options.clone()?).ok()?;
        opts.pointer("/settings/java/configuration/maven/globalSettings")?.as_str().map(Into::into)
    }
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("apache-maven-3.9.9");
    let mvn = home.join("bin").join(if cfg!(windows) { "mvn.cmd" } else { "mvn" });
    std::fs::create_dir_all(mvn.parent().unwrap()).unwrap();
    std::fs::write(&mvn, "").unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.home = home.to_string_lossy().into_owned();
    let configured = |s: &Settings| {
        let mut cfg = server("jdtls");
        configure_server(&mut cfg, tmp.path(), tmp.path(), s);
        global_settings(&cfg)
    };
    // No `conf/settings.xml`: nothing to pass.
    assert_eq!(configured(&s), None);
    let conf = home.join("conf").join("settings.xml");
    std::fs::create_dir_all(conf.parent().unwrap()).unwrap();
    std::fs::write(&conf, "<settings><mirrors/></settings>").unwrap();
    let expected = ide_core::canonicalize(&conf).unwrap();
    assert_eq!(configured(&s).map(std::path::PathBuf::from), Some(expected));
}

#[test]
fn the_repository_of_the_maven_installation_reaches_libraries_and_java_servers() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    ide_core::project_env::set(&root, vec![("MAVEN_OPTS".into(), None), ("MAVEN_ARGS".into(), None)]);
    std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
    let home = tmp.path().join("apache-maven-3.9.9");
    let mvn = home.join("bin").join(if cfg!(windows) { "mvn.cmd" } else { "mvn" });
    std::fs::create_dir_all(mvn.parent().unwrap()).unwrap();
    std::fs::create_dir_all(home.join("conf")).unwrap();
    std::fs::write(&mvn, "").unwrap();
    let repo = tmp.path().join("installed-repo");
    let named = |repo: &std::path::Path| {
        format!("<settings><localRepository>{}</localRepository></settings>", repo.to_string_lossy())
    };
    std::fs::write(home.join("conf/settings.xml"), named(&repo)).unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.home = home.to_string_lossy().into_owned();
    let user_home = tmp.path().join("home");
    let repository = |s: &Settings| crate::apply::settings_repository(&root, &root, s, &user_home);

    // No user settings: Maven reads the installation's.
    assert_eq!(repository(&s), Some(repo.clone()));
    // User settings that name no repository leave it to the installation too.
    let mut own = s.clone();
    own.languages.java.maven.user_settings = root.join("mine.xml").to_string_lossy().into_owned();
    std::fs::write(root.join("mine.xml"), "<settings/>").unwrap();
    assert_eq!(repository(&own), Some(repo));
    // The ones that name one win: configured, or `~/.m2/settings.xml` (`None`: the default the callers read).
    let mine = tmp.path().join("my-repo");
    std::fs::write(root.join("mine.xml"), named(&mine)).unwrap();
    assert_eq!(repository(&own), Some(mine.clone()));
    std::fs::create_dir_all(user_home.join(".m2")).unwrap();
    std::fs::write(user_home.join(".m2/settings.xml"), named(&mine)).unwrap();
    assert_eq!(repository(&s), None);
    std::fs::remove_file(user_home.join(".m2/settings.xml")).unwrap();
    // Gradle doesn't run this Maven.
    std::fs::rename(root.join("pom.xml"), root.join("build.gradle")).unwrap();
    assert_eq!(repository(&s), None);
    ide_core::project_env::remove(&root);
}

#[test]
fn rust_analyzer_check_command_and_toolchain() {
    if cfg!(windows) {
        return; // Unix paths and shells
    }
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.languages.rust.check_command = "clippy".into();
    s.languages.rust.stdlib = "/src/rust/library".into();
    s.languages.rust.rustfmt_args = "--edition 2024".into();
    let mut cfg = server("rust-analyzer");
    cfg.initialization_options =
        Some(toml::Value::try_from(serde_json::json!({ "cargo": { "features": "all" } })).unwrap());
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    let opts = serde_json::to_value(cfg.initialization_options.clone().unwrap()).unwrap();
    assert_eq!(opts["check"]["command"], "clippy");
    assert_eq!(opts["cargo"]["features"], "all", "existing options are kept");
    assert_eq!(opts["rustfmt"]["extraArgs"], serde_json::json!(["--edition", "2024"]));
    assert_eq!(cfg.env["RUST_SRC_PATH"], "/src/rust/library");
    // Unchanged settings produce an identical config (no needless restarts).
    let mut again = server("rust-analyzer");
    again.initialization_options =
        Some(toml::Value::try_from(serde_json::json!({ "cargo": { "features": "all" } })).unwrap());
    configure_server(&mut again, tmp.path(), tmp.path(), &s);
    assert_eq!(again, cfg);
}

#[test]
fn rust_analyzer_gets_the_chosen_cargo_features() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir(tmp.path().join("src")).unwrap();
    std::fs::write(tmp.path().join("src/lib.rs"), "").unwrap();
    let manifest = "[package]\nname = 'app'\nversion = '0.1.0'\nedition = '2021'\n[features]\nextra = []\n";
    std::fs::write(tmp.path().join("Cargo.toml"), manifest).unwrap();
    let mut s = Settings::default();
    let configured = |s: &Settings| {
        let mut cfg = server("rust-analyzer");
        configure_server(&mut cfg, tmp.path(), tmp.path(), s);
        cfg.initialization_options.map(|o| serde_json::to_value(o).unwrap())
    };
    assert_eq!(configured(&s), None);
    s.languages.rust.cargo_features.insert("app".into(), vec!["extra".into()]);
    let cargo = serde_json::json!({ "noDefaultFeatures": false, "features": ["extra"] });
    assert_eq!(configured(&s), Some(serde_json::json!({ "cargo": cargo })));
}

#[test]
fn typescript_workspace_version() {
    let tmp = tempfile::tempdir().unwrap();
    let lib = tmp.path().join("node_modules/typescript/lib");
    std::fs::create_dir_all(&lib).unwrap();
    std::fs::write(lib.join("tsserver.js"), "").unwrap();
    let mut s = Settings::default();
    assert_eq!(tsdk(tmp.path(), &s), Some(lib.clone()));
    s.languages.typescript.version = "bundled".into();
    assert_eq!(tsdk(tmp.path(), &s), None);
    s.languages.typescript.version = "workspace".into();
    assert_eq!(tsdk(tmp.path(), &s), Some(lib.clone()));
    let mut cfg = server("vtsls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    let opts = serde_json::to_value(cfg.initialization_options.unwrap()).unwrap();
    assert_eq!(opts["typescript"]["tsdk"], lib.to_string_lossy().as_ref());
}

#[test]
fn run_configs_use_selected_interpreter_and_package_manager() {
    if cfg!(windows) {
        return; // Unix paths and shells
    }
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    let python = fake_interpreter(tmp.path(), "opt/py/bin/python3");
    let python = python.to_string_lossy().into_owned();
    s.languages.python.interpreter = python.clone();
    s.languages.node.package_manager = "pnpm".into();
    let mut configs = vec![
        run("python", "uv", &["run", "python", "-m", "app"]),
        run("pytest", ".venv/bin/pytest", &[]),
        run("pytest", "uv", &["run", "pytest", "-x"]),
        run("npm", "npm", &["run", "dev"]),
        run("shell", "python3", &["x.py"]),
        run("django-test", "uv", &["run", "python", "manage.py", "test"]),
        run("django-test", ".venv/bin/python", &["manage.py", "test", "polls"]),
        run("python", "uv", &["run", "--with", "rich", "--no-sync", "main.py"]),
        run("unittest", "uv", &["run", "python", "-m", "unittest", "tests"]),
        run("celery", "python3", &["-m", "celery", "-A", "proj", "worker"]),
    ];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    assert_eq!(configs[0].command, python);
    assert_eq!(configs[0].args, ["-m", "app"]);
    assert_eq!(configs[1].command, python);
    assert_eq!(configs[1].args, ["-m", "pytest"]);
    assert_eq!(configs[2].args, ["-m", "pytest", "-x"]);
    assert_eq!(configs[3].command, "pnpm");
    assert_eq!(configs[4].command, "python3", "shell configs are left alone");
    // Django tests run on the selected interpreter, like `manage.py runserver`.
    assert_eq!(configs[5].command, python);
    assert_eq!(configs[5].args, ["manage.py", "test"]);
    assert_eq!(configs[6].command, python);
    assert_eq!(configs[6].args, ["manage.py", "test", "polls"]);
    // uv's own options stay with uv (#5874).
    assert_eq!(configs[7].command, "uv");
    assert_eq!(configs[7].args, ["run", "--with", "rich", "--no-sync", "main.py"]);
    assert_eq!(configs[8].command, python);
    assert_eq!(configs[8].args, ["-m", "unittest", "tests"]);
    assert_eq!(configs[9].command, python);
    assert_eq!(configs[9].args, ["-m", "celery", "-A", "proj", "worker"]);
}

#[test]
fn package_manager_override_updates_detected_npm_config_names() {
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.languages.node.package_manager = "npm".into();

    let mut install = run("npm", "bun", &["install"]);
    install.name = "bun install".into();
    let mut dev = run("npm", "bun", &["run", "dev"]);
    dev.name = "bun run dev".into();
    let mut workspace = run("npm", "bun", &["run", "build"]);
    workspace.name = "packages/web: bun run build".into();
    let mut user = run("npm", "bun", &["run", "custom"]);
    user.name = "bun run custom".into();
    user.detected = false;

    let mut configs = vec![install, dev, workspace, user];
    apply_to_run_configs(&mut configs, tmp.path(), &s);

    assert_eq!((configs[0].command.as_str(), configs[0].name.as_str()), ("npm", "npm install"));
    assert_eq!((configs[1].command.as_str(), configs[1].name.as_str()), ("npm", "npm run dev"));
    assert_eq!((configs[2].command.as_str(), configs[2].name.as_str()), ("npm", "packages/web: npm run build"));
    assert_eq!((configs[3].command.as_str(), configs[3].name.as_str()), ("bun", "bun run custom"));
}

#[test]
fn saved_python_configs_keep_their_explicit_interpreter() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let default = fake_venv(root, ".venv");
    let override_python = fake_venv(&root.join("member"), ".override");
    let relative_python = override_python.strip_prefix(root.join("member")).unwrap();
    let mut settings = Settings::default();
    settings.languages.python.interpreter = default.to_string_lossy().into_owned();

    for command in [&override_python, relative_python] {
        for kind in ["python", "pytest", "unittest", "django-test"] {
            let command = command.to_string_lossy();
            let mut config = run(kind, &command, &["main.py"]);
            config.detected = false;
            config.cwd = Some(Path::new("member").into());
            apply_to_run_configs(std::slice::from_mut(&mut config), root, &settings);
            assert_eq!(config.command, command);
            assert_eq!(config.env["VIRTUAL_ENV"], root.join("member").join(".override").to_string_lossy());
            let saved = without_derived(&config, root, &settings);
            assert_eq!(saved.command, command);
        }
    }
}

#[test]
fn npm_config_runs_on_its_own_node_interpreter() {
    if cfg!(windows) {
        return; // Unix paths
    }
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.languages.node.interpreter = "/opt/node22/bin/node".into();
    let mut own = run("npm", "npm", &["run", "dev"]);
    own.extras.params.insert("nodeInterpreter".into(), "/opt/node18/bin/node".into());
    let mut configs = vec![own, run("npm", "npm", &["run", "build"])];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    let first = |c: &RunConfig| c.env["PATH"].split(':').next().unwrap().to_owned();
    assert_eq!(first(&configs[0]), "/opt/node18/bin");
    assert_eq!(first(&configs[1]), "/opt/node22/bin", "the project's Node.js without one");
    // Saved without the derived PATH, keeping the choice itself.
    let saved = without_derived(&configs[0], tmp.path(), &s);
    assert!(!saved.env.contains_key("PATH"));
    assert_eq!(saved.extras.params["nodeInterpreter"], "/opt/node18/bin/node");
    // Chosen on a configuration loaded with the project's PATH: that PATH isn't kept either.
    let mut edited = configs[1].clone();
    edited.extras.params.insert("nodeInterpreter".into(), "/opt/node18/bin/node".into());
    let saved = without_derived(&edited, tmp.path(), &s);
    assert!(!saved.env.contains_key("PATH"));
    let mut reloaded = vec![saved];
    apply_to_run_configs(&mut reloaded, tmp.path(), &s);
    assert_eq!(first(&reloaded[0]), "/opt/node18/bin");
}

fn fake_jdk(dir: &Path) {
    std::fs::create_dir_all(dir.join("bin")).unwrap();
    crate::java::write_test_java(dir);
    std::fs::write(
        dir.join("release"),
        "JAVA_VERSION=\"17.0.9\"\nMODULES=\"java.base jdk.compiler jdk.jdi jdk.unsupported\"\n",
    )
    .unwrap();
    std::fs::write(dir.join("bin").join(crate::exe("javac")), "").unwrap();
}

#[test]
fn jar_application_runs_on_the_project_jdk_unless_a_jre_is_chosen() {
    let tmp = tempfile::tempdir().unwrap();
    let jdk = tmp.path().join("jbr");
    fake_jdk(&jdk);
    let mut s = Settings::default();
    let mut configs = vec![run("jar-application", "java", &["-jar", "app.jar"])];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    assert_eq!(configs[0].command, "java", "java on PATH without a project JDK");

    s.languages.java.jdk = jdk.to_string_lossy().into_owned();
    let chosen = tmp.path().join("other/bin/java").to_string_lossy().into_owned();
    let mut configs = vec![
        run("jar-application", "java", &["-jar", "app.jar"]),
        run("jar-application", &chosen, &["-jar", "app.jar"]),
    ];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    let java = crate::java::java_executable(&project_jdk(tmp.path(), &s).unwrap().home).to_string_lossy().into_owned();
    assert_eq!(configs[0].command, java);
    assert_eq!(configs[1].command, chosen, "an explicit JRE stays");
    // Saved as the default, so it follows a later Project JDK change.
    assert_eq!(without_derived(&configs[0], tmp.path(), &s).command, "java");
}

#[test]
fn project_jdk_and_maven_settings() {
    if cfg!(windows) {
        return; // Unix paths and shells
    }
    let tmp = tempfile::tempdir().unwrap();
    let jdk = tmp.path().join("jdk17");
    fake_jdk(&jdk);
    let maven = tmp.path().join("maven");
    std::fs::create_dir_all(maven.join("bin")).unwrap();
    std::fs::write(maven.join("bin/mvn"), "").unwrap();

    let mut s = Settings::default();
    assert_eq!(project_jdk(tmp.path(), &s), None);
    assert_eq!(maven_command(tmp.path(), &s), None);
    assert!(maven_options(tmp.path(), &s).is_empty());

    // Project-relative paths, a JDK's `bin/java`, a Maven home.
    s.languages.java.jdk = "jdk17/bin/java".into();
    s.languages.java.maven.home = maven.to_string_lossy().into_owned();
    s.languages.java.maven.user_settings = "/m2/settings.xml".into();
    s.languages.java.maven.toolchains = "/m2/toolchains.xml".into();
    s.languages.java.maven.local_repository = "/m2/repo".into();
    assert_eq!(project_jdk(tmp.path(), &s).map(|j| j.major), Some(17));
    assert_eq!(maven_command(tmp.path(), &s), Some(maven.join("bin/mvn")));
    assert_eq!(
        maven_options(tmp.path(), &s),
        ["-s", "/m2/settings.xml", "-t", "/m2/toolchains.xml", "-Dmaven.repo.local=/m2/repo"]
    );

    let mut configs = vec![run("maven", "./mvnw", &["package"]), run("gradle", "./gradlew", &["build"])];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    let home = project_jdk(tmp.path(), &s).unwrap().home.to_string_lossy().into_owned();
    assert_eq!(configs[0].command, maven.join("bin/mvn").to_string_lossy());
    assert_eq!(
        configs[0].args,
        ["-s", "/m2/settings.xml", "-t", "/m2/toolchains.xml", "-Dmaven.repo.local=/m2/repo", "package"]
    );
    assert_eq!(configs[0].env["JAVA_HOME"], home);
    assert_eq!(configs[1].env["JAVA_HOME"], home);
    // JUnit runs the build's own command line: the build's JDK, its command and arguments unchanged.
    let mut junit = vec![
        run("junit", "./mvnw", &["test", "-Dtest=a.T"]),
        run("junit", "./gradlew", &[":api:test", "--tests", "a.T"]),
    ];
    apply_to_run_configs(&mut junit, tmp.path(), &s);
    assert_eq!(
        (junit[0].command.as_str(), junit[0].args.as_slice()),
        ("./mvnw", &["test".to_owned(), "-Dtest=a.T".to_owned()][..])
    );
    assert_eq!(junit[0].env["JAVA_HOME"], home);
    assert_eq!(junit[1].command, "./gradlew");
    assert_eq!(junit[1].env["JAVA_HOME"], home);
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    assert_eq!(configs[0].args.len(), 6, "applied once");

    s.languages.java.jdk = "missing".into();
    assert_eq!(project_jdk(tmp.path(), &s), None);
}

/// A plugin's run of `mvn` (a Maven Helper goal) gets the Maven runner JRE like the IDE's own
/// Maven runs; its approved program is not replaced, and other programs keep their environment.
#[test]
fn a_plugin_maven_goal_runs_on_the_maven_runner_jre() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    for name in ["project-jdk", "runner-jdk"] {
        fake_jdk(&root.join(name));
    }
    let settings: Settings = serde_json::from_value(serde_json::json!({
        "languages": { "java": { "jdk": "project-jdk", "maven": { "runnerJre": "runner-jdk" } } }
    }))
    .unwrap();
    for program in ["/opt/maven/bin/mvn", "mvnw", "C:\\maven\\bin\\mvn.cmd"] {
        let mut config = run("plugin", program, &["package"]);
        crate::apply::apply_build_tool_env(&mut config, &root, &settings);
        assert_eq!(config.env["JAVA_HOME"], root.join("runner-jdk").to_string_lossy(), "{program}");
        assert_eq!(config.command, program);
    }
    let mut gradle = run("plugin", "gradlew", &["build"]);
    crate::apply::apply_build_tool_env(&mut gradle, &root, &settings);
    assert_eq!(gradle.env["JAVA_HOME"], root.join("project-jdk").to_string_lossy());
    let mut other = run("plugin", "bazel", &["build"]);
    crate::apply::apply_build_tool_env(&mut other, &root, &settings);
    assert!(other.env.is_empty());
    let mut explicit = run("plugin", "mvn", &["package"]);
    explicit.env.insert("JAVA_HOME".into(), "/plugin/chosen-jdk".into());
    crate::apply::apply_build_tool_env(&mut explicit, &root, &settings);
    assert_eq!(explicit.env["JAVA_HOME"], "/plugin/chosen-jdk");
}

#[test]
fn maven_runner_jre_overrides_the_project_jdk() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    for name in ["project-jdk", "runner-jdk", "next-jdk"] {
        fake_jdk(&root.join(name));
    }
    let mut settings: Settings = serde_json::from_value(serde_json::json!({
        "languages": { "java": {
            "jdk": "project-jdk",
            "maven": { "runnerJre": "runner-jdk" }
        } }
    }))
    .unwrap();
    for runner in ["", "runner-jdk", "runner-jdk/bin", "runner-jdk/bin/java"] {
        settings.languages.java.maven.runner_jre =
            if runner.ends_with("java") { format!("runner-jdk/bin/{}", exe("java")) } else { runner.into() };
        let expected = root.join(if runner.is_empty() { "project-jdk" } else { "runner-jdk" });
        assert_eq!(crate::apply::maven_build_env(&root, &settings, Some(8))["JAVA_HOME"], expected.to_string_lossy());
        for (detected, is_test, debug) in
            [(true, false, false), (false, false, false), (true, true, false), (true, true, true)]
        {
            let mut config = run("maven", "mvn", &["test"]);
            config.detected = detected;
            config.is_test = is_test;
            if debug {
                config.env.insert(
                    "MAVEN_OPTS".into(),
                    "-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=5005".into(),
                );
            }
            let mut configs =
                [config.clone(), run("gradle", "gradle", &["build"]), run("tomcat", "catalina", &["run"])];
            apply_to_run_configs(&mut configs, &root, &settings);
            assert_eq!(configs[0].env["JAVA_HOME"], expected.to_string_lossy());
            for other in &configs[1..] {
                assert_eq!(other.env["JAVA_HOME"], root.join("project-jdk").to_string_lossy());
            }
            let saved = without_derived(&configs[0], &root, &settings);
            assert!(!saved.env.contains_key("JAVA_HOME"));
            let mut next_settings = settings.clone();
            next_settings.languages.java.maven.runner_jre = "next-jdk".into();
            let mut next = saved;
            crate::apply::prepare_maven_run(&mut next, &root, &next_settings);
            assert_eq!(next.env["JAVA_HOME"], root.join("next-jdk").to_string_lossy());
            config.env.insert("JAVA_HOME".into(), "explicit-jdk".into());
            apply_to_run_configs(std::slice::from_mut(&mut config), &root, &settings);
            assert_eq!(config.env["JAVA_HOME"], "explicit-jdk");
        }
    }
    settings.languages.java.jdk.clear();
    settings.languages.java.maven.runner_jre.clear();
    assert!(crate::apply::maven_build_env(&root, &settings, None).is_empty());
    for release in [8, 17, 21] {
        let installed = crate::java::installed_jdks();
        let expected = crate::java::pick_jdk(&installed, Some(release));
        assert_eq!(crate::apply::maven_jdk(&root, &settings, Some(release)).as_ref(), expected);
    }
}

/// #12492: a member attached to the workspace with no Maven JDK of its own runs on the primary
/// project's; its own choices still win.
#[test]
fn a_workspace_member_inherits_the_maven_runner_jre() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (primary, member) = (base.join("primary"), base.join("member"));
    for jdk in ["primary/runner-jdk", "primary/project-jdk", "member/runner-jdk", "member/project-jdk"] {
        fake_jdk(&base.join(jdk));
    }
    let settings = |runner: &str, jdk: &str| {
        let mut s = Settings::default();
        s.languages.java.maven.runner_jre = runner.into();
        s.languages.java.jdk = jdk.into();
        s
    };
    // (primary's runner JRE and JDK, member's runner JRE and JDK, the configuration's own, what it runs on)
    for (p, m, own, expected) in [
        (("runner-jdk", "project-jdk"), ("", ""), None, "primary/runner-jdk"),
        (("", "project-jdk"), ("", ""), None, "primary/project-jdk"),
        (("runner-jdk", ""), ("runner-jdk", ""), None, "member/runner-jdk"),
        (("runner-jdk", ""), ("", "project-jdk"), None, "member/project-jdk"),
        (("runner-jdk", ""), ("", ""), Some("member/explicit"), "member/explicit"),
    ] {
        let mut config = run("maven", "mvn", &["install"]);
        config.id = if own.is_some() { "user-1" } else { "maven:goal:pom.xml:install" }.into();
        config.detected = false;
        if let Some(own) = own {
            config.env.insert("JAVA_HOME".into(), base.join(own).to_string_lossy().into_owned());
        }
        let primary_settings = settings(p.0, p.1);
        let fallback = Some((primary.as_path(), &primary_settings));
        crate::apply::prepare_maven_run_in(&mut config, &member, fallback, &settings(m.0, m.1));
        assert_eq!(Path::new(&config.env["JAVA_HOME"]), base.join(expected), "{p:?} {m:?}");
    }
}

/// #2433: a `JAVA_HOME` an IDE-generated build-tool configuration carries came from Settings, so
/// a corrected setting reaches the next run — also when an older version baked the value into a
/// temporary configuration (and persisted it). A configuration of the user's own keeps its
/// `JAVA_HOME`. Table-driven over the build-tool kinds and the state of the carried value.
#[test]
fn settings_win_over_a_generated_configurations_java_home() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    for name in ["old-jdk", "new-jdk", "user-jdk", "runner-jdk"] {
        fake_jdk(&root.join(name));
    }
    let old = root.join("old-jdk").to_string_lossy().into_owned();
    let new = root.join("new-jdk").to_string_lossy().into_owned();
    let user = root.join("user-jdk").to_string_lossy().into_owned();
    let runner = root.join("runner-jdk").to_string_lossy().into_owned();
    let gone = root.join("removed-jdk").to_string_lossy().into_owned(); // never created

    let mut settings = Settings::default();
    settings.languages.java.jdk = "new-jdk".into();
    assert_eq!(crate::apply::maven_build_env(&root, &settings, None)["JAVA_HOME"], new);

    let launch = |config: &RunConfig| {
        let mut c = config.clone();
        if c.kind == "maven" {
            // The Maven launcher's own path (`run_start`).
            crate::apply::prepare_maven_run(&mut c, &root, &settings);
        } else {
            apply_to_run_configs(std::slice::from_mut(&mut c), &root, &settings);
        }
        c
    };

    // (kind, id, carried JAVA_HOME, what it runs with, whether a save keeps it)
    for (kind, id, carried, runs_with, kept) in [
        // A Maven goal from the tool window: Settings win, whether the carried JDK still exists.
        ("maven", "maven:goal:pom.xml:compile", Some(old.as_str()), new.as_str(), false),
        ("maven", "maven:goal:pom.xml:compile", Some(gone.as_str()), new.as_str(), false),
        ("maven", "maven:goal:pom.xml:compile", None, new.as_str(), false),
        // A saved Maven configuration keeps the JDK it carries.
        ("maven", "maven:test", Some(user.as_str()), user.as_str(), true),
        ("maven", "my-goal", Some(user.as_str()), user.as_str(), true),
        // A Gradle task from the tool window: the Gradle JVM / Project JDK decides.
        ("gradle", "gradle:task:[\":\",\":app\"]:test", Some(user.as_str()), new.as_str(), false),
        ("gradle", "gradle:task:[\":\",\":app\"]:test", Some(gone.as_str()), new.as_str(), false),
        // A Gradle task of the user's own keeps its JDK.
        ("gradle", "my-task", Some(user.as_str()), user.as_str(), true),
        // Tomcat keeps the JDK it carries: it is a field of that configuration.
        ("tomcat", "tomcat:local", Some(user.as_str()), user.as_str(), true),
    ] {
        let command = if kind == "tomcat" { "catalina" } else { "mvn" };
        let mut config = run(kind, command, &["compile"]);
        config.id = id.into();
        config.detected = false;
        if let Some(home) = carried {
            config.env.insert("JAVA_HOME".into(), home.to_owned());
        }
        let case = format!("{kind} {id} carried={carried:?}");
        assert_eq!(launch(&config).env.get("JAVA_HOME").map(String::as_str), Some(runs_with), "{case}");
        // Saved: a derived value is dropped so a later settings change still reaches it; the
        // user's own value survives the round trip.
        let saved = without_derived(&config, &root, &settings);
        assert_eq!(saved.env.contains_key("JAVA_HOME"), kept, "{case} (saved={saved:?})");
        assert_eq!(launch(&saved).env.get("JAVA_HOME").map(String::as_str), Some(runs_with), "{case} (after a save)");
    }
    // A corrected setting reaches a goal configuration that was saved with the old JDK baked in,
    // without reopening the project: the Maven runner JRE (the reporter's field, #2433) wins.
    let mut goal = run("maven", "mvn", &["compile"]);
    goal.id = "maven:goal:pom.xml:compile".into();
    goal.detected = false;
    goal.env.insert("JAVA_HOME".into(), old.clone());
    let saved = without_derived(&goal, &root, &settings);
    assert!(!saved.env.contains_key("JAVA_HOME"));
    let mut moved = settings.clone();
    moved.languages.java.maven.runner_jre = "runner-jdk".into();
    let mut next = saved;
    crate::apply::prepare_maven_run(&mut next, &root, &moved);
    assert_eq!(next.env["JAVA_HOME"], runner);
}

#[test]
fn maven_daemon_uses_the_runner_jre_version() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    for major in [8, 21] {
        let home = root.join(format!("jdk{major}"));
        fake_jdk(&home);
        std::fs::write(home.join("release"), format!("JAVA_VERSION=\"{major}\"\n")).unwrap();
    }
    let mvn = root.join("maven/bin").join(if cfg!(windows) { "mvn.cmd" } else { "mvn" });
    let mvnd = root.join("mvnd/bin").join(if cfg!(windows) { "mvnd.cmd" } else { "mvnd" });
    for path in [&mvn, &mvnd] {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }
    let mut settings = Settings::default();
    settings.languages.java.maven.home = "maven".into();
    settings.languages.java.maven.mvnd_home = "mvnd".into();
    settings.languages.java.maven.daemon = true;
    for (project, runner, expected) in [(8, 21, &mvnd), (21, 8, &mvn)] {
        settings.languages.java.jdk = format!("jdk{project}");
        settings.languages.java.maven.runner_jre = format!("jdk{runner}");
        assert_eq!(maven_command(&root, &settings).as_ref(), Some(expected));
    }
}

#[test]
fn servers_that_import_the_build_find_the_configured_maven_and_gradle() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let bin = |home: &str, unix: &str, windows: &str| {
        let bin = root.join(home).join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(if cfg!(windows) { windows } else { unix }), "").unwrap();
        bin
    };
    let maven = bin("maven", "mvn", "mvn.cmd");
    let gradle = bin("gradle", "gradle", "gradle.bat");
    let mvnd = bin("mvnd", "mvnd", "mvnd.cmd");
    let mut s = Settings::default();
    s.languages.java.maven.home = "maven".into();
    s.languages.java.gradle.distribution = ide_core::settings::GradleDistribution::Local;
    s.languages.java.gradle.home = "gradle".into();
    // These servers know `mvn` only.
    s.languages.java.maven.daemon = true;
    s.languages.java.maven.mvnd_home = mvnd.parent().unwrap().to_string_lossy().into_owned();
    for name in ["java-analyzer", "kotlin-lsp", "kotlin-language-server", "metals"] {
        let mut cfg = server(name);
        configure_server(&mut cfg, root, root, &s);
        let path: Vec<_> = std::env::split_paths(&cfg.env["PATH"]).take(2).collect();
        assert_eq!(path, [maven.clone(), gradle.clone()], "{name}");

        let mut cfg = server(name);
        configure_server(&mut cfg, root, root, &Settings::default());
        assert!(!cfg.env.contains_key("PATH"), "{name}: nothing configured");
    }
}

#[test]
fn maven_options_carry_active_profiles_into_the_command_line() {
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.active_profiles = "dev, integration".into();
    assert_eq!(maven_options(tmp.path(), &s), ["-P", "dev, integration"]);
    s.languages.java.maven.active_profiles = "  ".into();
    assert!(maven_options(tmp.path(), &s).is_empty());

    // A run configuration's own -P wins; repeated application does not duplicate the settings group.
    s.languages.java.maven.active_profiles = "dev".into();
    let mut configs = vec![run("maven", "./mvnw", &["package"])];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    assert_eq!(configs[0].args, ["-P", "dev", "package"]);
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    assert_eq!(configs[0].args, ["-P", "dev", "package"]);
    let mut configured = vec![run("maven", "./mvnw", &["-P", "prod", "package"])];
    apply_to_run_configs(&mut configured, tmp.path(), &s);
    assert_eq!(configured[0].args, ["-P", "prod", "package"]);
}

#[test]
fn always_update_snapshots_adds_dash_u_once() {
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.update_snapshots = true;
    assert_eq!(maven_options(tmp.path(), &s), ["-U"]);
    let mut configs = vec![run("maven", "./mvnw", &["package"])];
    for _ in 0..2 {
        apply_to_run_configs(&mut configs, tmp.path(), &s);
        assert_eq!(configs[0].args, ["-U", "package"]);
    }
    let mut own = vec![run("maven", "./mvnw", &["--update-snapshots", "package"])];
    apply_to_run_configs(&mut own, tmp.path(), &s);
    assert_eq!(own[0].args, ["--update-snapshots", "package"]);

    // Settings apply to the stored configuration at each launch, so turning it off drops -U.
    s.languages.java.maven.update_snapshots = false;
    let mut stored = vec![run("maven", "./mvnw", &["package"])];
    apply_to_run_configs(&mut stored, tmp.path(), &s);
    assert_eq!(stored[0].args, ["package"]);
}

#[test]
fn maven_profile_and_toolchain_overrides_accept_every_option_form() {
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.active_profiles = "a".into();
    s.languages.java.maven.toolchains = "config files/toolchains.xml".into();
    let toolchains = tmp.path().join("config files/toolchains.xml").to_string_lossy().into_owned();
    assert_eq!(maven_options(tmp.path(), &s), ["-t", &toolchains, "-P", "a"]);
    for own in [
        vec!["-P", "b,!c", "-t", "own file.xml"],
        vec!["-Pb,!c", "-town file.xml"],
        vec!["--activate-profiles", "b,!c", "--toolchains", "own file.xml"],
        vec!["--activate-profiles=b,!c", "--toolchains=own file.xml"],
    ] {
        let mut args = own.clone();
        args.push("test");
        let mut config = run("maven", "mvn", &args);
        config.detected = false;
        for _ in 0..3 {
            apply_to_run_configs(std::slice::from_mut(&mut config), tmp.path(), &s);
            assert_eq!(config.args, args, "configuration options win: {own:?}");
        }
    }
}

#[test]
fn maven_goal_profiles_combine_settings_and_checkboxes_but_keep_explicit_overrides() {
    use crate::apply::prepare_maven_run;

    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.active_profiles = "a".into();
    s.languages.java.maven.toolchains = "config files/toolchains.xml".into();
    let mut config = run("maven", "mvn", &["test", "-Pb,!c"]);
    config.id = "maven:goal:pom.xml:test".into();
    config.detected = false;
    let mut expected = maven_options(tmp.path(), &s);
    expected.extend(["test".into(), "-Pb,!c".into()]);
    for _ in 0..3 {
        prepare_maven_run(&mut config, tmp.path(), &s);
        assert_eq!(config.args, expected);
        apply_to_run_configs(std::slice::from_mut(&mut config), tmp.path(), &s);
        assert_eq!(config.args, expected);
    }
    s.languages.java.maven.active_profiles = "new".into();
    prepare_maven_run(&mut config, tmp.path(), &s);
    assert_eq!(&config.args[2..], ["-P", "new", "test", "-Pb,!c"]);

    for own in
        [vec!["-P", "prod"], vec!["-Pprod"], vec!["--activate-profiles", "prod"], vec!["--activate-profiles=prod"]]
    {
        let mut args = vec!["test"];
        args.extend(own);
        let mut config = run("maven", "mvn", &args);
        config.id = format!("maven:goal:pom.xml:{}", args.join(" "));
        config.detected = false;
        for _ in 0..3 {
            prepare_maven_run(&mut config, tmp.path(), &s);
            assert_eq!(&config.args[2..], args);
        }
    }
}

#[test]
fn maven_launch_refreshes_attached_and_long_settings_prefixes() {
    use crate::apply::prepare_maven_run;

    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("pom.xml"), "<project/>").unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.active_profiles = "new".into();
    s.languages.java.maven.toolchains = "new toolchains.xml".into();
    for prefix in [
        vec!["-told file.xml", "-Pa"],
        vec!["--toolchains", "old file.xml", "--activate-profiles", "a"],
        vec!["--toolchains=old file.xml", "--activate-profiles=a"],
    ] {
        for id in
            ["maven:goal:pom.xml:test", "maven:test", "context:maven:test:ExampleTest", "workspace:abc:maven:test"]
        {
            let mut args = prefix.clone();
            args.push("test");
            let mut config = run("maven", "mvn", &args);
            config.id = id.into();
            config.detected = !id.starts_with("maven:goal:");
            let mut expected = maven_options(tmp.path(), &s);
            expected.push("test".into());
            for _ in 0..3 {
                prepare_maven_run(&mut config, tmp.path(), &s);
                assert_eq!(config.args, expected, "{id}: {prefix:?}");
            }
        }
    }
}

#[test]
fn maven_options_carry_the_thread_count_into_the_command_line() {
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    assert!(maven_options(tmp.path(), &s).is_empty(), "empty settings add nothing");

    s.languages.java.maven.user_settings = "m2/settings.xml".into();
    s.languages.java.maven.local_repository = "m2/repo".into();
    s.languages.java.maven.threads = "4".into();
    let settings_file = tmp.path().join("m2/settings.xml").to_string_lossy().into_owned();
    let repo = tmp.path().join("m2/repo").to_string_lossy().into_owned();
    assert_eq!(
        maven_options(tmp.path(), &s),
        ["-s", settings_file.as_str(), &format!("-Dmaven.repo.local={repo}"), "-T", "4"]
    );

    // A core multiplier passes through; anything Maven would reject is dropped
    // rather than failing every build.
    s.languages.java.maven.threads = "2.5C".into();
    assert!(maven_options(tmp.path(), &s).ends_with(&["-T".to_owned(), "2.5C".to_owned()]));
    s.languages.java.maven.threads = "abc".into();
    assert!(!maven_options(tmp.path(), &s).iter().any(|a| a == "-T"));

    // Run configurations get the options ahead of the goals, once per launch.
    s.languages.java.maven.threads = "2C".into();
    let mut configs = vec![run("maven", "./mvnw", &["package"]), run("maven", "./mvnw", &["-T", "8", "package"])];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    let args: Vec<String> = configs[0].args.clone();
    assert_eq!(args[args.len() - 3..].join(" "), "-T 2C package", "the settings' thread count leads the goals");
    let args: Vec<String> = configs[1].args.clone();
    assert_eq!(args[args.len() - 3..].join(" "), "-T 8 package", "the configuration's own -T wins");
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    assert_eq!(configs[0].args.iter().filter(|a| a.as_str() == "-T").count(), 1, "applied once");
}

#[test]
fn saved_maven_goal_configs_take_the_configured_launcher() {
    if cfg!(windows) {
        return; // Unix paths
    }
    let tmp = tempfile::tempdir().unwrap();
    let maven = tmp.path().join("maven");
    std::fs::create_dir_all(maven.join("bin")).unwrap();
    std::fs::write(maven.join("bin/mvn"), "").unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.home = maven.to_string_lossy().into_owned();
    s.languages.java.maven.user_settings = "/m2/settings.xml".into();

    // A goal configuration saved from the tool window (`mvn -s … clean`):
    // the bare launcher resolves to the configured Maven home (#328) and its
    // own args are left alone.
    let mut saved = run("maven", "mvn", &["-s", "/m2/settings.xml", "clean"]);
    saved.detected = false;
    // A custom path / the wrapper stay as configured.
    let mut custom = run("maven", "/opt/other/bin/mvn", &["package"]);
    custom.detected = false;
    let mut wrapper = run("maven", "./mvnw", &["package"]);
    wrapper.detected = false;
    let mut configs = vec![saved, custom, wrapper];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    assert_eq!(configs[0].command, maven.join("bin/mvn").to_string_lossy());
    assert_eq!(configs[0].args, ["-s", "/m2/settings.xml", "clean"], "saved args are kept");
    assert_eq!(configs[1].command, "/opt/other/bin/mvn");
    assert_eq!(configs[2].command, "./mvnw");
}

#[test]
fn maven_launch_refreshes_legacy_defaults_but_keeps_user_overrides() {
    use crate::apply::prepare_maven_run;

    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("pom.xml"), "<project/>").unwrap();
    let home = tmp.path().join("new-maven");
    std::fs::create_dir_all(home.join("bin")).unwrap();
    let launcher = home.join("bin").join(if cfg!(windows) { "mvn.cmd" } else { "mvn" });
    std::fs::write(&launcher, "").unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.home = home.to_string_lossy().into_owned();
    s.languages.java.maven.user_settings = "new-settings.xml".into();
    s.languages.java.maven.local_repository = "new-repo".into();
    let options = maven_options(tmp.path(), &s);

    for id in [
        "maven:goal:pom.xml:test",
        "maven:test",
        "context:maven:test:src/test/java/ExampleTest.java",
        "context:target:context:maven:test:src/test/java/ExampleTest.java:ExampleTest#example",
        "workspace:abc:maven:test",
        "context:target:context:workspace:abc:maven:test:src/test/java/ExampleTest.java:ExampleTest#example",
    ] {
        let mut config = run(
            "maven",
            "//?/UNC/server/old-maven/bin/mvn.cmd",
            &["-s", "old-settings.xml", "-Dmaven.repo.local=old-repo", "test", "-Dtest=ExampleTest#example"],
        );
        config.id = id.into();
        config.detected = !id.starts_with("maven:goal:");
        let original = config.clone();
        prepare_maven_run(&mut config, tmp.path(), &s);
        assert_eq!(config.command, launcher.to_string_lossy(), "{id}");
        assert_eq!(
            config.args,
            [options.clone(), vec!["test".into(), "-Dtest=ExampleTest#example".into()]].concat(),
            "{id}"
        );
        // Rerunning the stored configuration reads settings again, without changing the stored input.
        s.languages.java.maven.local_repository = "other-repo".into();
        let mut rerun = original;
        prepare_maven_run(&mut rerun, tmp.path(), &s);
        assert!(rerun.args.contains(&format!("-Dmaven.repo.local={}", tmp.path().join("other-repo").display())));
        s.languages.java.maven.local_repository = "new-repo".into();
    }

    for args in [
        vec!["-s", "own-settings.xml", "-Dmaven.repo.local=own-repo", "test"],
        vec!["--settings=own-settings.xml", "-D", "maven.repo.local=own-repo", "test"],
        vec!["--settings=own-settings.xml", "--define", "maven.repo.local=own-repo", "test"],
        vec!["--settings=own-settings.xml", "--define=maven.repo.local=own-repo", "test"],
    ] {
        let mut config = run("maven", "mvn", &args);
        config.detected = false;
        prepare_maven_run(&mut config, tmp.path(), &s);
        assert_eq!(config.command, launcher.to_string_lossy());
        assert_eq!(config.args, args);
    }

    let mut explicit = run("maven", "/custom/mvn", &["-s", "own-settings.xml", "-Dmaven.repo.local=own-repo", "test"]);
    explicit.detected = false;
    prepare_maven_run(&mut explicit, tmp.path(), &s);
    assert_eq!(explicit.command, "/custom/mvn");
    assert_eq!(explicit.args, ["-s", "own-settings.xml", "-Dmaven.repo.local=own-repo", "test"]);

    // A gutter configuration derived from a user-edited default must keep that user's choices.
    let mut saved = explicit.clone();
    saved.id = "maven:test".into();
    ide_run::save_user_configs(tmp.path(), &[saved]).unwrap();
    explicit.id = "context:maven:test:src/test/java/ExampleTest.java".into();
    explicit.detected = true;
    prepare_maven_run(&mut explicit, tmp.path(), &s);
    assert_eq!(explicit.command, "/custom/mvn");
    assert_eq!(explicit.args, ["-s", "own-settings.xml", "-Dmaven.repo.local=own-repo", "test"]);

    std::fs::create_dir(tmp.path().join("child")).unwrap();
    std::fs::write(tmp.path().join("child/pom.xml"), "<project/>").unwrap();
    let mut nested = explicit.clone();
    nested.id = "maven:test:child".into();
    nested.detected = false;
    ide_run::save_user_configs(tmp.path(), &[nested]).unwrap();
    explicit.id = "context:maven:test:child:src/test/java/ExampleTest.java".into();
    prepare_maven_run(&mut explicit, tmp.path(), &s);
    assert_eq!(explicit.command, "/custom/mvn", "an edited child must not fall back to the parent's defaults");
    assert_eq!(explicit.args, ["-s", "own-settings.xml", "-Dmaven.repo.local=own-repo", "test"]);
}

#[test]
fn maven_goal_keeps_explicit_settings_and_nested_wrapper() {
    use crate::apply::prepare_maven_run;

    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir(tmp.path().join("child")).unwrap();
    let wrapper = tmp.path().join("child").join(if cfg!(windows) { "mvnw.cmd" } else { "mvnw" });
    std::fs::write(&wrapper, "").unwrap();
    let mut config = run("maven", "old-maven", &["-s", "old-settings.xml", "-s", "own-settings.xml", "test"]);
    config.id = "maven:goal:child/pom.xml:-s own-settings.xml test".into();
    config.cwd = Some("child".into());
    config.detected = false;
    let mut s = Settings::default();
    s.languages.java.maven.user_settings = "new-settings.xml".into();
    prepare_maven_run(&mut config, tmp.path(), &s);
    assert_eq!(config.command, wrapper.to_string_lossy());
    assert_eq!(config.args, ["-s", "own-settings.xml", "test"]);
}

#[test]
fn persisting_a_maven_goal_keeps_explicit_options_equal_to_the_defaults() {
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.languages.java.maven.user_settings = tmp.path().join("settings.xml").to_string_lossy().into_owned();
    s.languages.java.maven.local_repository = tmp.path().join("repo").to_string_lossy().into_owned();
    let options = maven_options(tmp.path(), &s);
    for goals in [vec![options[2].clone(), "test".into()], [options.clone(), vec!["test".into()]].concat()] {
        let mut config = run("maven", "mvn", &[]);
        config.id = format!("maven:goal:pom.xml:{}", goals.join(" "));
        config.detected = false;
        config.args = goals.clone();
        apply_to_run_configs(std::slice::from_mut(&mut config), tmp.path(), &s);
        let kept = without_derived(&config, tmp.path(), &s);
        assert_eq!(kept.args, goals);
    }
}

#[test]
fn web_ls_follows_the_primary_and_respects_existing_settings() {
    use crate::apply::{language_servers, with_custom_servers};
    let mut langs = ide_language::LanguageRegistry::load(None).unwrap().all();
    let mut settings = Settings::default();
    let root = tempfile::tempdir().unwrap();
    for lang in &langs {
        let id = lang.id.as_str();
        let primary = match id {
            "typescript" | "typescriptreact" | "javascript" | "javascriptreact" => "vtsls",
            "html" => "vscode-html-language-server",
            "css" | "scss" | "less" => "vscode-css-language-server",
            "vue" => "vue-language-server",
            "svelte" => "svelte-language-server",
            "astro" => "astro-ls",
            _ => continue,
        };
        let servers = language_servers(id, &lang.language_servers, &settings, root.path());
        let i = servers.iter().position(|s| s.name == primary).unwrap();
        let web = &servers[i + 1];
        assert_eq!(web.name, "web-ls", "{id}");
        assert!(web.fallback && !servers[i].fallback, "{id}");
        assert_eq!(web.args, ["--stdio"]);
        assert!(servers.iter().any(|s| matches!(s.name.as_str(), "eslint" | "stylelint")), "{id}");
    }
    let web = settings.language_servers.entry("web-ls".into()).or_default();
    web.command = "web-ls".into();
    web.languages = vec!["vue".into()];
    with_custom_servers(&mut langs, &settings);
    let names = |id: &str, settings: &Settings| {
        let lang = langs.iter().find(|l| l.id.as_str() == id).unwrap();
        language_servers(id, &lang.language_servers, settings, root.path())
            .into_iter()
            .map(|s| s.name)
            .collect::<Vec<_>>()
    };
    assert!(!names("typescript", &settings).iter().any(|n| n == "web-ls"));
    assert_eq!(names("vue", &settings).iter().filter(|n| *n == "web-ls").count(), 1);
    settings.language_servers.get_mut("web-ls").unwrap().enabled = false;
    assert!(!names("vue", &settings).iter().any(|n| n == "web-ls"));
}

#[test]
fn language_server_settings_disable_add_and_override() {
    use crate::apply::{language_servers, server_launch_overrides, server_protocol_overrides, with_custom_servers};
    use ide_core::settings::LanguageServerSettings;
    use serde_json::json;

    let mut s = Settings::default();
    s.language_servers.insert("pylsp".into(), LanguageServerSettings { enabled: false, ..Default::default() });
    s.language_servers.insert(
        "pylyzer".into(),
        LanguageServerSettings {
            command: "pylyzer".into(),
            args: Some(vec!["--server".into()]),
            languages: vec!["python".into()],
            root_markers: vec!["pyproject.toml".into()],
            ..Default::default()
        },
    );
    let defined = [server("basedpyright"), server("pylsp")];
    let names = |v: Vec<LanguageServerConfig>| v.into_iter().map(|c| c.name).collect::<Vec<_>>();
    let root = tempfile::tempdir().unwrap();
    assert_eq!(names(language_servers("python", &defined, &s, root.path())), ["basedpyright", "pylyzer"]);
    assert_eq!(names(language_servers("rust", &[server("rust-analyzer")], &s, root.path())), ["rust-analyzer"]);

    // Listed with the tools even while disabled.
    let mut langs = ide_language::LanguageRegistry::load(None).unwrap().all();
    with_custom_servers(&mut langs, &s);
    let python = langs.iter().find(|l| l.id.as_str() == "python").unwrap();
    let mut pylyzer = python.language_servers.iter().find(|c| c.name == "pylyzer").unwrap().clone();
    assert_eq!(pylyzer.root_markers, ["pyproject.toml"]);
    server_launch_overrides(&mut pylyzer, &s);
    assert_eq!((pylyzer.command.as_str(), pylyzer.args.as_slice()), ("pylyzer", &["--server".to_string()][..]));

    // A hand-defined server named like a built-in one only overrides how it
    // launches: languages and root markers stay the built-in definition's.
    s.language_servers.insert(
        "ruff".into(),
        LanguageServerSettings {
            command: "/opt/ruff".into(),
            args: Some(vec!["server".into(), "--preview".into()]),
            languages: vec!["python".into()],
            root_markers: vec!["pyproject.toml".into()],
            ..Default::default()
        },
    );
    let mut langs = ide_language::LanguageRegistry::load(None).unwrap().all();
    with_custom_servers(&mut langs, &s);
    let python = langs.iter().find(|l| l.id.as_str() == "python").unwrap();
    assert_eq!(python.language_servers.iter().filter(|c| c.name == "ruff").count(), 1);
    let mut ruff = python.language_servers.iter().find(|c| c.name == "ruff").unwrap().clone();
    assert_eq!(ruff.root_markers, ["ruff.toml", ".ruff.toml", "pyproject.toml#tool.ruff"]);
    assert!(ruff.require_root_marker);
    server_launch_overrides(&mut ruff, &s);
    assert_eq!(
        (ruff.command.as_str(), ruff.args.as_slice()),
        ("/opt/ruff", &["server".to_string(), "--preview".to_string()][..])
    );
    s.languages.ruff.configuration_directory = "ruff-config".into();
    let defined = [server("ruff")];
    assert!(!language_servers("python", &defined, &s, root.path())[0].require_root_marker);

    s.language_servers.insert(
        "rust-analyzer".into(),
        LanguageServerSettings {
            env: BTreeMap::from([("RA_LOG".into(), "info".into())]),
            initialization_options: Some(json!({ "check": { "command": "clippy" } })),
            settings: Some(json!({ "rust-analyzer": { "cargo": { "features": "all" } } })),
            ..Default::default()
        },
    );
    let mut ra = server("rust-analyzer");
    ra.args = vec!["--stdio".into()];
    ra.initialization_options = Some(toml::Value::Table(toml::toml! { checkOnSave = false }));
    server_launch_overrides(&mut ra, &s);
    assert_eq!(ra.args, ["--stdio"], "no args setting keeps the definition's");
    server_protocol_overrides(&mut ra, &s);
    assert_eq!(ra.env["RA_LOG"], "info");
    let init = serde_json::to_value(ra.initialization_options.unwrap()).unwrap();
    assert_eq!(init, json!({ "checkOnSave": false, "check": { "command": "clippy" } }));
    assert_eq!(ra.settings, Some(json!({ "rust-analyzer": { "cargo": { "features": "all" } } })));
    assert!(ra.features.is_empty() && ra.code_action_kinds.is_empty(), "no setting keeps the definition's");

    // `features` / `codeActionKinds` replace the definition's; empty lifts them.
    let mut pylsp = server("pylsp");
    pylsp.features = vec!["code-action".into()];
    pylsp.code_action_kinds = vec!["refactor".into()];
    s.language_servers.insert(
        "pylsp".into(),
        LanguageServerSettings {
            features: Some(vec!["code-action".into(), "hover".into()]),
            code_action_kinds: Some(vec![]),
            ..Default::default()
        },
    );
    server_protocol_overrides(&mut pylsp, &s);
    assert_eq!(pylsp.features, ["code-action", "hover"]);
    assert!(pylsp.code_action_kinds.is_empty());
    let parsed: LanguageServerSettings =
        serde_json::from_value(json!({ "features": ["code-action"], "codeActionKinds": ["refactor"] })).unwrap();
    assert_eq!(parsed.code_action_kinds, Some(vec!["refactor".to_string()]));
}

#[test]
fn a_server_path_to_a_jar_runs_with_java_jar() {
    use crate::apply::server_launch_overrides;
    use ide_core::settings::LanguageServerSettings;
    let mut s = Settings::default();
    let jar = "/opt/groovy/build/libs/groovy-language-server-all.JAR";
    s.language_servers.insert(
        "groovy-language-server".into(),
        LanguageServerSettings { command: jar.into(), args: Some(vec!["--verbose".into()]), ..Default::default() },
    );
    let mut groovy = server("groovy-language-server");
    server_launch_overrides(&mut groovy, &s);
    assert_eq!(groovy.command, "java");
    assert_eq!(groovy.args, ["-jar", jar, "--verbose"]);

    // A project JDK is the one that runs it.
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("jdk");
    let java = crate::java::java_executable(&home);
    std::fs::create_dir_all(java.parent().unwrap()).unwrap();
    std::fs::write(&java, "").unwrap();
    std::fs::write(home.join("release"), "JAVA_VERSION=\"21.0.2\"\n").unwrap();
    s.languages.java.jdk = home.to_string_lossy().into_owned();
    configure_server(&mut groovy, tmp.path(), tmp.path(), &s);
    assert!(groovy.command.ends_with(&*Path::new("jdk").join(java.strip_prefix(&home).unwrap()).to_string_lossy()));
    assert!(Path::new(&groovy.command).is_file(), "{}", groovy.command);
}

#[test]
fn ruff_server_uses_the_formatter_path_with_tools_path_precedence() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut s = Settings::default();

    // Empty settings keep the definition's command.
    let mut cfg = server("ruff");
    configure_server(&mut cfg, root, root, &s);
    assert_eq!(cfg.command, "ruff");

    // A project-relative formatter path resolves against the project root.
    s.languages.ruff.path = "tools/ruff".into();
    let mut relative = server("ruff");
    configure_server(&mut relative, root, root, &s);
    assert_eq!(Path::new(&relative.command), root.join("tools/ruff"));

    // An absolute formatter path stays as written.
    let absolute = root.join("opt/ruff");
    s.languages.ruff.path = absolute.to_string_lossy().into_owned();
    let mut absolute_cfg = server("ruff");
    configure_server(&mut absolute_cfg, root, root, &s);
    assert_eq!(Path::new(&absolute_cfg.command), absolute);

    // A blank formatter path is empty.
    s.languages.ruff.path = "  ".into();
    let mut blank = server("ruff");
    configure_server(&mut blank, root, root, &s);
    assert_eq!(blank.command, "ruff");

    // Tools › Tools path wins when both are set.
    s.languages.ruff.path = "tools/ruff".into();
    s.tools.insert("ruff".into(), ide_core::settings::ToolSettings { path: "tools/general-ruff".into() });
    let mut general = server("ruff");
    configure_server(&mut general, root, root, &s);
    assert_eq!(Path::new(&general.command), root.join("tools/general-ruff"));

    // An explicit Language Servers command keeps winning over both.
    let mut explicit = LanguageServerConfig { command: "/opt/ruff-nightly".into(), ..server("ruff") };
    configure_server(&mut explicit, root, root, &s);
    assert_eq!(explicit.command, "/opt/ruff-nightly");
}

#[test]
fn ruff_configuration_directory_resolves_files_and_validates_pyproject() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let dir = root.join("shared ruff");
    std::fs::create_dir_all(&dir).unwrap();
    assert_eq!(ruff_configuration(root, "").unwrap(), None);
    assert!(ruff_configuration(root, &dir.to_string_lossy()).unwrap_err().message.contains("has no"));

    let ruff = dir.join("ruff.toml");
    std::fs::write(&ruff, "line-length = 100\n").unwrap();
    assert_eq!(ruff_configuration(root, &dir.to_string_lossy()).unwrap(), Some(ruff.clone()));
    assert_eq!(ruff_configuration(root, &ruff.to_string_lossy()).unwrap(), Some(ruff));

    std::fs::remove_file(dir.join("ruff.toml")).unwrap();
    let pyproject = dir.join("pyproject.toml");
    std::fs::write(&pyproject, "[project]\nname = \"x\"\n").unwrap();
    assert!(ruff_configuration(root, &dir.to_string_lossy()).unwrap_err().message.contains("has no"));
    std::fs::write(&pyproject, "[tool.ruff]\nline-length = 100\n").unwrap();
    assert_eq!(ruff_configuration(root, &dir.to_string_lossy()).unwrap(), Some(pyproject.clone()));

    let mut settings = Settings::default();
    settings.languages.ruff.configuration_directory = dir.to_string_lossy().into_owned();
    let mut cfg = server("ruff");
    configure_server(&mut cfg, root, root, &settings);
    let configured = dir.join("pyproject.toml").to_string_lossy().into_owned();
    assert_eq!(
        cfg.settings.as_ref().and_then(|s| s.get("configuration")).and_then(|v| v.as_str()),
        Some(configured.as_str())
    );
}

#[test]
fn ruff_configuration_falls_back_to_pre_commit_hooks() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let config = root.join("pre-commit").join("pyproject.toml");
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    std::fs::write(&config, "[tool.ruff]\nline-length = 100\n").unwrap();
    let other_dir = root.join("other");
    let other = other_dir.join("ruff.toml");
    std::fs::create_dir_all(&other_dir).unwrap();
    std::fs::write(&other, "line-length = 88\n").unwrap();
    let write = |yaml: &str| std::fs::write(root.join(".pre-commit-config.yaml"), yaml).unwrap();

    // No pre-commit file, then a hook whose target does not exist, then malformed YAML.
    assert_eq!(ruff_configuration(root, "").unwrap(), None);
    let missing = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff-check
        args: ["--config", "missing/pyproject.toml"]
"#;
    write(missing);
    assert_eq!(ruff_configuration(root, "").unwrap(), None);
    write("repos: [not closed\n");
    assert_eq!(ruff_configuration(root, "").unwrap(), None);

    // Flow style, quoted, with arguments around --config.
    let flow = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    rev: v0.14.14
    hooks:
      - id: ruff-check
        args: ["--config", "pre-commit/pyproject.toml", "--output-format", "github", "--fix"]
        types: [python]
      - id: ruff-format
        args: ["--config=pre-commit/pyproject.toml"]
"#;
    write(flow);
    assert_eq!(ruff_configuration(root, "").unwrap(), Some(config.clone()));

    // Block style, single-quoted, CRLF, comments after the key and the value.
    let block = r#"repos:
  - repo: https://gitcode.com/gh_mirrors/ru/ruff-pre-commit
    rev: v0.14.14
    hooks:
      - id: ruff
        args: # config
          - --config
          - 'pre-commit/pyproject.toml'  # path
"#;
    write(&block.replace('\n', "\r\n"));
    assert_eq!(ruff_configuration(root, "").unwrap(), Some(config.clone()));

    // Unquoted flow value with a trailing comment, then unquoted --config=path.
    let unquoted = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff
        args: [--config, pre-commit/pyproject.toml] # format
"#;
    write(unquoted);
    assert_eq!(ruff_configuration(root, "").unwrap(), Some(config.clone()));
    let equals = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff
        args: [--config=pre-commit/pyproject.toml]
"#;
    write(equals);
    assert_eq!(ruff_configuration(root, "").unwrap(), Some(config.clone()));

    #[cfg(windows)]
    {
        let backslash = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff
        args: ["--config", "pre-commit\\pyproject.toml"]
"#;
        write(backslash);
        assert_eq!(ruff_configuration(root, "").unwrap(), Some(config.clone()));
    }

    // Hooks of other repositories are ignored, also when a Ruff repo follows.
    let other_repo = r#"repos:
  - repo: https://example.com/ruff
    hooks:
      - id: ruff
        args: ["--config", "other/ruff.toml"]
"#;
    write(other_repo);
    assert_eq!(ruff_configuration(root, "").unwrap(), None);
    let mixed = r#"repos:
  - repo: https://example.com/hooks
    hooks:
      - id: ruff
        args: ["--config", "other/ruff.toml"]
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff
        args: ["--config", "pre-commit/pyproject.toml"]
"#;
    write(mixed);
    assert_eq!(ruff_configuration(root, "").unwrap(), Some(config.clone()));

    // The first hook with an existing target wins; a later hook is tried after one with none.
    let multiple = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff-check
        args: ["--config", "missing.toml"]
      - id: ruff-format
        args: ["--config=pre-commit/pyproject.toml"]
"#;
    write(multiple);
    assert_eq!(ruff_configuration(root, "").unwrap(), Some(config.clone()));

    // A hook repeating --config uses the last one, as Ruff does.
    let last_wins = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff
        args: ["--config", "other/ruff.toml", "--config", "pre-commit/pyproject.toml"]
"#;
    write(last_wins);
    assert_eq!(ruff_configuration(root, "").unwrap(), Some(config.clone()));
    let last_wins = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff
        args: ["--config", "pre-commit/pyproject.toml", "--config", "other/ruff.toml"]
"#;
    write(last_wins);
    assert_eq!(ruff_configuration(root, "").unwrap(), Some(other.clone()));
    let last_missing = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff
        args: ["--config", "pre-commit/pyproject.toml", "--config", "missing.toml"]
"#;
    write(last_missing);
    assert_eq!(ruff_configuration(root, "").unwrap(), None);

    // A configured directory or file still wins, and an invalid one still errors.
    write(flow);
    assert_eq!(ruff_configuration(root, &other_dir.to_string_lossy()).unwrap(), Some(other.clone()));
    assert_eq!(ruff_configuration(root, &other.to_string_lossy()).unwrap(), Some(other));
    let empty = root.join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    assert!(ruff_configuration(root, &empty.to_string_lossy()).unwrap_err().message.contains("has no"));
}

#[test]
fn ruff_pre_commit_config_ungates_the_server() {
    use crate::apply::language_servers;

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let config = root.join("pre-commit").join("pyproject.toml");
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    std::fs::write(&config, "[tool.ruff]\nline-length = 100\n").unwrap();
    let mut defined = server("ruff");
    defined.require_root_marker = true;
    defined.root_markers = vec!["ruff.toml".into(), ".ruff.toml".into(), "pyproject.toml#tool.ruff".into()];
    let s = Settings::default();

    // Neither a root marker nor a referenced config: still gated.
    assert!(language_servers("python", &[defined.clone()], &s, root)[0].require_root_marker);
    let mut cfg = defined.clone();
    configure_server(&mut cfg, root, root, &s);
    assert!(cfg.settings.as_ref().and_then(|v| v.get("configuration")).is_none());
    let missing = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff
        args: ["--config", "missing.toml"]
"#;
    std::fs::write(root.join(".pre-commit-config.yaml"), missing).unwrap();
    assert!(language_servers("python", &[defined.clone()], &s, root)[0].require_root_marker);
    let mut cfg = defined.clone();
    configure_server(&mut cfg, root, root, &s);
    assert!(cfg.settings.as_ref().and_then(|v| v.get("configuration")).is_none());

    // A pre-commit-referenced config lets the server serve the project root itself.
    let referenced = r#"repos:
  - repo: https://github.com/astral-sh/ruff-pre-commit
    hooks:
      - id: ruff-check
        args: ["--config", "pre-commit/pyproject.toml"]
"#;
    std::fs::write(root.join(".pre-commit-config.yaml"), referenced).unwrap();
    let servers = language_servers("python", &[defined.clone()], &s, root);
    assert!(!servers[0].require_root_marker);
    assert!(servers[0].root_markers.is_empty());
    let mut cfg = defined;
    configure_server(&mut cfg, root, root, &s);
    let expected = config.to_string_lossy().into_owned();
    assert_eq!(
        cfg.settings.as_ref().and_then(|s| s.get("configuration")).and_then(|v| v.as_str()),
        Some(expected.as_str())
    );
}

#[test]
fn jdtls_jdk_setting() {
    if cfg!(windows) {
        return; // Unix paths
    }
    let tmp = tempfile::tempdir().unwrap();
    fake_jdk(&tmp.path().join("jdk17"));
    let mut s = Settings::default();
    assert_eq!(jdtls_jdk(tmp.path(), &s), Ok(None));
    // Separate from the project JDK, which run configurations keep using.
    s.languages.java.jdk = "jdk17".into();
    assert_eq!(jdtls_jdk(tmp.path(), &s), Ok(None));
    s.languages.java.jdtls_jdk = "jdk17/bin".into();
    assert_eq!(jdtls_jdk(tmp.path(), &s).unwrap().map(|j| j.major), Some(17));
    std::fs::write(
        tmp.path().join("jdk17/release"),
        "JAVA_VERSION=\"25\"\nIMAGE_TYPE=\"JRE\"\nMODULES=\"java.base jdk.compiler jdk.jdi jdk.unsupported\"\n",
    )
    .unwrap();
    assert!(jdtls_jdk(tmp.path(), &s).unwrap_err().contains("full JDK"));
    // A chosen path that is not a JDK is an error, not a silent fallback.
    std::fs::create_dir(tmp.path().join("not-a-jdk")).unwrap();
    s.languages.java.jdtls_jdk = "not-a-jdk".into();
    assert!(jdtls_jdk(tmp.path(), &s).unwrap_err().contains("is not a JDK home"));
    // A JDK removed after it was chosen (a version manager upgraded it) says so.
    s.languages.java.jdtls_jdk = "jdk17.0.1".into();
    let err = jdtls_jdk(tmp.path(), &s).unwrap_err();
    assert!(err.contains("jdk17.0.1 does not exist") && err.contains("Languages & Frameworks › Java"), "{err}");

    let bundle = tmp.path().join("outside-scan/jdk25.jdk");
    let home = bundle.join("Contents/Home");
    fake_jdk(&home);
    for path in [&bundle, &home, &home.join("bin"), &home.join("bin/java")] {
        s.languages.java.jdtls_jdk = path.to_string_lossy().into_owned();
        assert_eq!(jdtls_jdk(tmp.path(), &s).unwrap().unwrap().home, ide_core::canonicalize(&home).unwrap());
    }
    std::fs::write(home.join("bin/java"), "#!/bin/sh\nexit 126\n").unwrap();
    let error = jdtls_jdk(tmp.path(), &s).unwrap_err();
    assert!(error.contains(home.to_string_lossy().as_ref()) && error.contains("cannot run"), "{error}");
}

#[test]
fn terminal_activation_for_project_venv() {
    if cfg!(windows) {
        return; // Unix paths and shells
    }
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    assert_eq!(terminal_activation(tmp.path(), &s, "/bin/zsh"), None);
    fake_venv(tmp.path(), ".venv");
    let line = terminal_activation(tmp.path(), &s, "/bin/zsh").unwrap();
    assert!(line.starts_with("source '") && line.ends_with("/activate'"), "{line}");
    assert_eq!(terminal_activation(tmp.path(), &s, "/usr/bin/fish"), None, "no activate.fish");
    assert_eq!(terminal_activation(tmp.path(), &s, "docker"), None, "not a shell");
    s.languages.python.activate_virtualenv = false;
    assert_eq!(terminal_activation(tmp.path(), &s, "/bin/zsh"), None);
}

#[test]
fn terminal_activation_for_windows_shell_paths() {
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.languages.python.interpreter = fake_venv(tmp.path(), ".venv with spaces 'quoted'").to_string_lossy().into_owned();
    let bin = tmp.path().join(".venv with spaces 'quoted'").join(bin_dir());
    for (shell, script, powershell) in [
        (r"C:\Program Files\PowerShell\7\pwsh.exe", "Activate.ps1", true),
        (r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe", "Activate.ps1", true),
        (r"C:\Windows\System32\cmd.exe", "activate.bat", false),
    ] {
        assert_eq!(terminal_activation(tmp.path(), &s, shell), None, "missing {script}");
        let path = bin.join(script);
        std::fs::write(&path, "").unwrap();
        let expected = if powershell {
            format!("& '{}'", path.to_string_lossy().replace('\'', "''"))
        } else {
            format!("\"{}\"", path.display())
        };
        assert_eq!(terminal_activation(tmp.path(), &s, shell), Some(expected), "{shell}");
        std::fs::remove_file(path).unwrap();
    }
    assert_eq!(terminal_activation(tmp.path(), &s, ""), None);
    assert_eq!(terminal_activation(tmp.path(), &s, "   "), None);
}

#[test]
fn pip_list_output_is_parsed() {
    let out = "$ python -m pip list\n[{\"name\": \"requests\", \"version\": \"2.32.0\"}]\n";
    let pkgs = parse_pip_list(out).unwrap();
    assert_eq!(pkgs[0].name, "requests");
    assert_eq!(pkgs[0].version, "2.32.0");
    assert_eq!(pkgs[0].latest_version, None);
}

#[test]
fn outdated_pip_list_carries_the_latest_version() {
    // pip, then uv (compact JSON after a line about the environment).
    for out in [
        "$ python -m pip list --outdated\n[{\"name\": \"six\", \"version\": \"1.15.0\", \"latest_version\": \"1.17.0\", \"latest_filetype\": \"wheel\"}]\n",
        "Using Python 3.14.7 environment at: /venv\n[{\"name\":\"six\",\"version\":\"1.15.0\",\"latest_version\":\"1.17.0\",\"latest_filetype\":\"wheel\"}]\n",
    ] {
        let pkgs = parse_pip_list(out).unwrap();
        assert_eq!(pkgs.len(), 1, "{out}");
        assert_eq!(pkgs[0].latest_version.as_deref(), Some("1.17.0"));
    }
    assert!(parse_pip_list("$ python -m pip list --outdated\n[]\n").unwrap().is_empty());
    assert!(parse_pip_list("$ python -m pip list --outdated\n").is_err());
}

#[test]
fn pip_retry_warnings_mean_the_check_is_incomplete() {
    let warning = "WARNING: Retrying (Retry(total=0, connect=None, read=None, redirect=None, status=None)) after connection broken by 'NewConnectionError(…)': /simple/six/";
    // Offline: nothing listed. Partly offline: some packages listed, others silently left out.
    for out in [
        format!("$ python -m pip list --outdated\n{warning}\n[]\n"),
        format!("{warning}\n[{{\"name\": \"idna\", \"version\": \"3.6\", \"latest_version\": \"3.20\"}}]\n"),
    ] {
        assert!(crate::python::pip_request_failed(&out), "{out}");
    }
    assert!(!crate::python::pip_request_failed("$ python -m pip list --outdated\n[]\n"));
}

#[test]
fn the_outdated_check_stops_at_its_deadline() {
    let cancel = ide_core::CancellationToken::new();
    let started = std::time::Instant::now();
    let result: ide_core::IdeResult<()> =
        crate::python::with_deadline(&cancel, std::time::Duration::from_millis(100), |token| {
            while !token.is_cancelled() {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(ide_core::IdeError::cancelled())
        });
    assert_eq!(result.unwrap_err().kind, ide_core::error::ErrorKind::TimedOut);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    // Finishing in time, or being cancelled by the caller, is reported as such.
    assert!(crate::python::with_deadline(&cancel, std::time::Duration::from_secs(60), |_| Ok(())).is_ok());
    cancel.cancel();
    let result: ide_core::IdeResult<()> =
        crate::python::with_deadline(&cancel, std::time::Duration::from_secs(60), |_| {
            Err(ide_core::IdeError::cancelled())
        });
    assert_eq!(result.unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
}

/// A directory whose `typing.py` breaks any interpreter that imports it from there.
fn shadowing_dir() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("typing.py"), "raise ImportError('shadowed stdlib')\n").unwrap();
    std::fs::write(dir.path().join("logging.py"), "raise ImportError('shadowed stdlib')\n").unwrap();
    dir
}

#[test]
fn venv_creation_ignores_modules_in_the_working_directory() {
    let Some(python) = crate::exec::which("python3") else { return };
    let shadow = shadowing_dir();
    // Precondition: without isolation the shadowing module is picked up.
    let plain =
        std::process::Command::new(&python).args(["-c", "import typing"]).current_dir(shadow.path()).output().unwrap();
    assert!(!plain.status.success());
    let target = tempfile::tempdir().unwrap();
    let location = target.path().join(".venv");
    // `--without-pip` keeps the test fast; the stdlib imports of `venv` still happen.
    let mut args = crate::python::venv_args(&location);
    args.push("--without-pip".into());
    crate::exec::stream(&python, &args, Some(shadow.path()), &[], &Default::default(), &|_| {}).unwrap();
    assert!(location.join("pyvenv.cfg").is_file());
}

#[test]
fn a_virtualenv_inherits_the_base_packages_only_when_asked() {
    let Some(python) = crate::exec::which("python3") else { return };
    let dir = tempfile::tempdir().unwrap();
    for inherit in [false, true] {
        let location = dir.path().join(format!("venv-{inherit}"));
        let which = |tool: &str| crate::exec::which(tool);
        let venv = crate::python::VenvTool::Venv;
        crate::python::create_venv_with(venv, &python, &location, false, inherit, which, &Default::default(), &|_| {})
            .unwrap();
        let cfg = std::fs::read_to_string(location.join("pyvenv.cfg")).unwrap();
        assert!(cfg.contains(&format!("include-system-site-packages = {inherit}")), "{cfg}");
    }
}

#[cfg(unix)]
#[test]
fn a_failed_or_cancelled_virtualenv_is_removed_but_not_the_users_files() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    // Like `python -m venv` whose pip step fails: the interpreter is there, the activate scripts are not.
    let base = |name: &str, end: &str| {
        let python = tmp.path().join(name);
        let script = format!(
            "#!/bin/sh\nfor last; do :; done\nmkdir -p \"$last/bin\"\n\
             touch \"$last/pyvenv.cfg\" \"$last/bin/python\"\necho ready\n{end}\n"
        );
        std::fs::write(&python, script).unwrap();
        std::fs::set_permissions(&python, std::fs::Permissions::from_mode(0o755)).unwrap();
        python
    };
    let (failing, hanging) = (base("failing", "exit 1"), base("hanging", "exec sleep 30"));
    let create = |base: &Path, location: &Path| {
        let cancel = CancellationToken::new();
        let on_line = |line: String| {
            if line.contains("ready") && base == hanging {
                cancel.cancel();
            }
        };
        let venv = crate::python::VenvTool::Venv;
        crate::python::create_venv_with(venv, base, location, false, false, |_| None, &cancel, &on_line)
    };
    for base in [&failing, &hanging] {
        let missing = tmp.path().join("missing");
        assert!(create(base, &missing).is_err());
        assert!(!missing.exists());

        let empty = tmp.path().join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert!(create(base, &empty).is_err());
        assert_eq!(std::fs::read_dir(&empty).unwrap().count(), 0);

        let used = tmp.path().join(format!("used-{}", base.file_name().unwrap().to_string_lossy()));
        std::fs::create_dir_all(&used).unwrap();
        std::fs::write(used.join("notes.txt"), "mine").unwrap();
        assert!(create(base, &used).is_err());
        assert!(used.join("notes.txt").is_file());
    }
}

#[cfg(unix)]
#[test]
fn uv_inherits_the_base_packages_and_no_venv_base_is_inherited_from() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    // A fake uv that records its arguments and fails, so nothing else runs.
    let uv = tmp.path().join("uv");
    let log = tmp.path().join("args");
    std::fs::write(&uv, format!("#!/bin/sh\necho \"$@\" > '{}'\nexit 1\n", log.display())).unwrap();
    std::fs::set_permissions(&uv, std::fs::Permissions::from_mode(0o755)).unwrap();
    let which = |tool: &str| (tool == "uv").then(|| uv.clone());
    let base = tmp.path().join("python3");
    let create = |tool, base: &Path, inherit| {
        let location = tmp.path().join("new");
        crate::python::create_venv_with(tool, base, &location, false, inherit, which, &Default::default(), &|_| {})
    };
    assert!(create(crate::python::VenvTool::Uv, &base, true).is_err());
    assert!(std::fs::read_to_string(&log).unwrap().trim_end().ends_with("--system-site-packages"));
    assert!(create(crate::python::VenvTool::Uv, &base, false).is_err());
    assert!(!std::fs::read_to_string(&log).unwrap().contains("--system-site-packages"));
    // A virtualenv as the base: refused before any tool runs, as its packages would not be inherited.
    let venv = tmp.path().join("venv");
    std::fs::create_dir_all(venv.join("bin")).unwrap();
    std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin").unwrap();
    std::fs::remove_file(&log).unwrap();
    for tool in [crate::python::VenvTool::Uv, crate::python::VenvTool::Venv] {
        let err = create(tool, &venv.join("bin/python"), true).unwrap_err();
        assert!(err.message.contains("is a virtual environment"), "{}", err.message);
    }
    assert!(!log.exists());
}

#[test]
fn env_tools_are_reported_missing_before_they_run() {
    // Without uv / Poetry on PATH the error names the install, not a spawn failure.
    let dir = tempfile::tempdir().unwrap();
    let location = dir.path().join(".venv");
    let base = dir.path().join("python");
    fn none(_: &str) -> Option<std::path::PathBuf> {
        None
    }
    let uv = crate::python::create_venv_with(
        crate::python::VenvTool::Uv,
        &base,
        &location,
        false,
        false,
        none,
        &Default::default(),
        &|_| {},
    )
    .unwrap_err();
    assert!(uv.message.contains("uv is not installed"), "{}", uv.message);
    let poetry = crate::python::create_venv_with(
        crate::python::VenvTool::Poetry,
        &base,
        &location,
        false,
        false,
        none,
        &Default::default(),
        &|_| {},
    )
    .unwrap_err();
    assert!(poetry.message.contains("Poetry is not installed"), "{}", poetry.message);
    let conda = crate::python::create_venv_with(
        crate::python::VenvTool::Conda,
        &base,
        &location,
        false,
        false,
        none,
        &Default::default(),
        &|_| {},
    )
    .unwrap_err();
    assert!(conda.message.contains("conda is not installed"), "{}", conda.message);
    let pipenv = crate::python::create_venv_with(
        crate::python::VenvTool::Pipenv,
        &base,
        &location,
        true,
        false,
        none,
        &Default::default(),
        &|_| {},
    )
    .unwrap_err();
    assert!(pipenv.message.contains("Pipenv is not installed"), "{}", pipenv.message);
    std::fs::write(dir.path().join("hatch.toml"), "").unwrap();
    let hatch = crate::python::create_venv_with(
        crate::python::VenvTool::Hatch,
        &base,
        &location,
        false,
        false,
        none,
        &Default::default(),
        &|_| {},
    )
    .unwrap_err();
    assert!(hatch.message.contains("Hatch is not installed"), "{}", hatch.message);
    let listed =
        crate::python::hatch_envs_with(dir.path(), none, Duration::from_secs(5), &Default::default()).unwrap_err();
    assert!(listed.message.contains("Hatch is not installed"), "{}", listed.message);
    // An existing environment is refused before any tool runs.
    std::fs::create_dir_all(&location).unwrap();
    std::fs::write(location.join("pyvenv.cfg"), "home = /python").unwrap();
    let again = crate::python::create_venv_with(
        crate::python::VenvTool::Uv,
        &base,
        &location,
        false,
        false,
        none,
        &Default::default(),
        &|_| {},
    )
    .unwrap_err();
    assert!(again.message.contains("already contains a virtual environment"), "{}", again.message);
}

#[test]
fn an_existing_conda_environment_is_not_recreated() {
    // `conda-meta/` marks a conda prefix: refuse before `conda create` would fail obscurely.
    let dir = tempfile::tempdir().unwrap();
    let location = dir.path().join("envs").join("ds");
    let base = dir.path().join("python");
    std::fs::create_dir_all(location.join("conda-meta")).unwrap();
    fn none(_: &str) -> Option<std::path::PathBuf> {
        None
    }
    let err = crate::python::create_venv_with(
        crate::python::VenvTool::Conda,
        &base,
        &location,
        false,
        false,
        none,
        &Default::default(),
        &|_| {},
    )
    .unwrap_err();
    assert!(err.message.contains("already contains a conda environment"), "{}", err.message);
}

#[test]
fn a_conda_error_shows_what_is_missing_not_the_channel_hints() {
    // conda 26's output for an unavailable Python, as it streams it.
    let lines: Vec<String> = [
        "Channels:",
        " - conda-forge",
        "Solving environment: ...working... failed",
        "",
        "PackagesNotFoundInChannelsError: The following packages are not available from current channels:",
        "",
        "  - python=3.99",
        "",
        "Current channels:",
        "",
        "  - https://conda.anaconda.org/conda-forge",
        "",
        "To search for alternate channels that may provide the conda package you're",
        "looking for, navigate to",
        "",
        "    https://anaconda.org",
    ]
    .map(str::to_owned)
    .into();
    assert_eq!(
        crate::python::conda_error(&lines).as_deref(),
        Some(
            "PackagesNotFoundInChannelsError: The following packages are not available from current channels:\n  - python=3.99"
        )
    );
    assert_eq!(crate::python::conda_error(&["Solving environment: done".to_owned()]), None);
}

#[test]
fn a_bare_python_version_is_passed_to_conda_as_it_is() {
    use crate::python::bare_version;
    assert_eq!(bare_version(Path::new("3.10")), Some("3.10"));
    for base in ["3", "3.", "/usr/bin/python3.12", "python3.12", "3.12a1", ""] {
        assert_eq!(bare_version(Path::new(base)), None, "{base}");
    }
}

#[test]
fn conda_creates_named_environments_in_its_envs_directory() {
    use crate::python::conda_create_args;
    use std::path::Path;
    assert_eq!(conda_create_args(Path::new("demo"), Some("3.12.4")), ["create", "-n", "demo", "-y", "python=3.12"]);
    assert_eq!(conda_create_args(Path::new("/work/app/.conda"), None), ["create", "-p", "/work/app/.conda", "-y"]);
    for path in [r"C:\envs\demo", "envs/demo", "D:demo", ".."] {
        assert_eq!(conda_create_args(Path::new(path), None)[1], "-p", "{path}");
    }
}

/// A conda record of `package` in the environment at `prefix`, holding the `.dist-info` of `dist`.
fn conda_record(prefix: &Path, package: &str, dist: &str) {
    std::fs::create_dir_all(prefix.join("conda-meta")).unwrap();
    let files = [format!("lib/python3.12/site-packages/{dist}-1.0.dist-info/METADATA"), format!("bin/{package}")];
    let record = serde_json::json!({ "name": package, "version": "1.0", "files": files });
    std::fs::write(prefix.join(format!("conda-meta/{package}-1.0-py_0.json")), record.to_string()).unwrap();
}

#[test]
fn conda_changes_only_the_packages_conda_installed() {
    use crate::python::{conda_change, conda_constraint, conda_owned};
    assert_eq!(conda_constraint("Django == 5.0"), Some(("Django", "==5.0".to_owned())));
    assert_eq!(conda_constraint("numpy>=2.1"), Some(("numpy", ">=2.1".to_owned())));
    for pip_only in
        ["requests[socks]", "pkg; python_version<'3.12'", "pkg~=1.0", "git+https://x/y", "pkg @ https://x", ""]
    {
        assert_eq!(conda_constraint(pip_only), None, "{pip_only}");
    }
    let env = tempfile::tempdir().unwrap();
    let prefix = env.path();
    conda_record(prefix, "pytorch", "torch");
    conda_record(prefix, "typing_extensions", "typing_extensions");
    std::fs::write(prefix.join("conda-meta/history"), "").unwrap();
    let owned = conda_owned(prefix);
    assert_eq!(owned.get("torch").map(String::as_str), Some("pytorch"));
    assert_eq!(owned.get("typing_extensions").map(String::as_str), Some("typing_extensions"));
    let p = prefix.display().to_string();
    let args = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    // Through the PyPI name, to the conda package; a new version or an upgrade.
    assert_eq!(conda_change(prefix, "torch==2.5", false), Some(args(&["install", "-p", &p, "-y", "pytorch==2.5"])));
    assert_eq!(
        conda_change(prefix, "Typing-Extensions", true),
        Some(args(&["update", "-p", &p, "-y", "typing_extensions"]))
    );
    // New packages and pip's are pip's; so is a requirement conda can't read.
    assert_eq!(conda_change(prefix, "graphviz", false), None);
    assert_eq!(conda_change(prefix, "torch[cuda]", false), None);
}

#[test]
#[cfg(unix)]
fn conda_environments_change_condas_packages_with_conda_and_the_rest_with_pip() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let script = |path: &Path, body: String| {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    // An installation with an environment where conda installed `six`.
    let root = tmp.path().join("miniforge3");
    std::fs::create_dir_all(root.join("condabin")).unwrap();
    let env = root.join("envs/demo");
    conda_record(&env, "six", "six");
    let conda_log = tmp.path().join("conda.log");
    let pip_log = tmp.path().join("pip.log");
    script(&root.join("bin/conda"), format!("#!/bin/sh\necho \"$@\" >> '{}'\n", conda_log.display()));
    let python = env.join("bin/python");
    script(&python, format!("#!/bin/sh\necho \"$@\" >> '{}'\n", pip_log.display()));
    let log = |p: &Path| std::fs::read_to_string(p).unwrap_or_default();
    let cancel = Default::default();
    let prefix = env.display();

    // A new package goes to pip, and conda is not asked.
    crate::python::install_package(&python, "requests", false, false, None, &cancel, &|_| {}).unwrap();
    assert!(log(&pip_log).contains("-m pip install requests"), "{}", log(&pip_log));
    assert!(log(&conda_log).is_empty(), "{}", log(&conda_log));
    // conda's own package: another version, an upgrade and removal (only that package) by conda.
    crate::python::install_package(&python, "six==1.16.0", false, false, None, &cancel, &|_| {}).unwrap();
    assert!(log(&conda_log).contains(&format!("install -p {prefix} -y six==1.16.0")), "{}", log(&conda_log));
    crate::python::install_package(&python, "six", true, false, None, &cancel, &|_| {}).unwrap();
    assert!(log(&conda_log).contains(&format!("update -p {prefix} -y six")));
    crate::python::uninstall_package(&python, "six", &cancel, &|_| {}).unwrap();
    assert!(log(&conda_log).contains(&format!("remove -p {prefix} -y --force six")));
    crate::python::uninstall_package(&python, "requests", &cancel, &|_| {}).unwrap();
    assert!(log(&pip_log).contains("-m pip uninstall -y requests"), "{}", log(&pip_log));
    assert!(!log(&conda_log).contains("requests"));
}

#[test]
#[cfg(unix)]
fn a_named_conda_environment_is_found_where_conda_put_it() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("miniconda3");
    let conda = tmp.path().join("conda");
    // `create -n <name>` makes <root>/envs/<name> with a copy of the base python; `env list` names every env.
    let python = tmp.path().join("python");
    std::fs::write(&python, "#!/bin/sh\necho 'Python 3.12.1'\n").unwrap();
    std::fs::set_permissions(&python, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(
        &conda,
        format!(
            "#!/bin/sh\nroot='{root}'\nif [ \"$1\" = env ]; then echo '# conda environments:'; echo \"base  $root\"; \
             for e in \"$root\"/envs/*/; do [ -d \"$e\" ] && echo \"$(basename \"$e\")  ${{e%/}}\"; done; exit 0; fi\n\
             [ \"$1 $2\" = 'create -n' ] || exit 2\nmkdir -p \"$root/envs/$3/bin\"\ncp '{python}' \"$root/envs/$3/bin/python\"\necho created\n",
            root = root.display(),
            python = python.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&conda, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    let base = python.clone();
    let which = |tool: &str| (tool == "conda").then(|| conda.clone());
    let create = || {
        crate::python::create_venv_with(
            crate::python::VenvTool::Conda,
            &base,
            Path::new("ds"),
            false,
            false,
            which,
            &Default::default(),
            &|_| {},
        )
    };
    let sdk = create().unwrap();
    assert_eq!(&*sdk.path, root.join("envs/ds/bin/python").as_path());
    let again = create().unwrap_err();
    assert!(again.message.contains("named ds already exists"), "{}", again.message);
}

#[test]
#[cfg(unix)]
fn pipenv_creates_the_projects_environment_and_never_replaces_one() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let tmp = ide_core::canonicalize(tmp.path()).unwrap();
    let project = tmp.join("shop");
    let home = tmp.join("workon/custom-shop");
    std::fs::create_dir_all(&project).unwrap();
    let python = tmp.join("python");
    std::fs::write(&python, "#!/bin/sh\necho 'Python 3.12.1'\n").unwrap();
    std::fs::set_permissions(&python, std::fs::Permissions::from_mode(0o755)).unwrap();
    // `--venv` fails until the environment exists; `--python` creates it outside the project,
    // records the project in `.project` and writes a Pipfile.
    let pipenv = tmp.join("pipenv");
    std::fs::write(
        &pipenv,
        format!(
            "#!/bin/sh\nhome='{home}'\nif [ \"$1\" = --venv ]; then [ -f \"$home/pyvenv.cfg\" ] || exit 1; echo \"$home\"; exit 0; fi\n\
             [ \"$PIPENV_YES\" = 1 ] || exit 3\necho \"$@\" >> calls\n[ \"$1\" = --python ] || exit 0\n\
             mkdir -p \"$home/bin\"\ncp '{python}' \"$home/bin/python\"\necho 'version = 3.12.1' > \"$home/pyvenv.cfg\"\n\
             touch Pipfile\npwd -P > \"$home/.project\"\n",
            home = home.display(),
            python = python.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&pipenv, std::fs::Permissions::from_mode(0o755)).unwrap();
    let which = |tool: &str| (tool == "pipenv").then(|| pipenv.clone());
    let create = |install: bool| {
        crate::python::create_venv_with(
            crate::python::VenvTool::Pipenv,
            &python,
            &project.join(".venv"),
            install,
            false,
            which,
            &Default::default(),
            &|_| {},
        )
    };
    let calls = || std::fs::read_to_string(project.join("calls")).unwrap_or_default();
    // The project had no Pipfile: the one pipenv writes is installed from, as asked.
    let sdk = create(true).unwrap();
    assert_eq!(&*sdk.path, home.join("bin/python").as_path());
    assert_eq!((sdk.name.as_str(), sdk.source.as_str()), ("Python 3.12 (Pipenv: shop)", "pipenv"));
    assert_eq!(calls(), format!("--python {}\ninstall --dev\n", python.display()));
    // An existing environment is reused, never created again with `--python` (which replaces one
    // of another version); one pipenv left without `.project` is still the project's.
    std::fs::remove_file(home.join(".project")).unwrap();
    assert_eq!(create(false).unwrap().source, "pipenv");
    assert_eq!(calls().lines().count(), 2);
    // On another Python than the base, nothing runs and the error says what to do.
    std::fs::write(home.join("pyvenv.cfg"), "version = 3.11.4\n").unwrap();
    let err = create(true).unwrap_err();
    assert!(err.message.contains("Python 3.11 environment, not Python 3.12"), "{}", err.message);
    assert!(err.message.contains("pipenv --rm"), "{}", err.message);
    assert_eq!(calls().lines().count(), 2);
}

#[test]
fn hatch_lists_the_projects_own_environments_default_first() {
    use crate::python::parse_hatch_envs;
    let out = r#"{"docs":{"type":"virtual"},"default":{"type":"virtual"},"hatch-build":{"builder":true},"hatch-test.py3.12":{"python":"3.12"},"test.py3.12":{"python":"3.12"}}"#;
    assert_eq!(parse_hatch_envs(out).unwrap(), ["default", "docs", "test.py3.12"]);
    assert_eq!(parse_hatch_envs(&format!("a warning\n{out}\n")).unwrap().len(), 3);
    assert!(parse_hatch_envs("not json").unwrap().is_empty());
    assert!(parse_hatch_envs("{broken").is_err());
}

#[test]
fn hatch_environment_choices_require_hatch_configuration() {
    use crate::python::hatch_envs_with;
    let tmp = tempfile::tempdir().unwrap();
    let pyproject = tmp.path().join("pyproject.toml");
    let no_lookup = |_: &str| panic!("Hatch must not run for an unconfigured project");
    let timeout = Duration::from_secs(5);
    assert!(hatch_envs_with(tmp.path(), no_lookup, timeout, &Default::default()).unwrap().is_empty());
    std::fs::write(&pyproject, "[build-system]\nbuild-backend = 'hatchling.build'\n").unwrap();
    assert!(hatch_envs_with(tmp.path(), no_lookup, timeout, &Default::default()).unwrap().is_empty());
    let missing = |_: &str| None;
    std::fs::write(&pyproject, "[tool.hatch.envs.docs]\n").unwrap();
    assert!(hatch_envs_with(tmp.path(), missing, timeout, &Default::default()).is_err());
    std::fs::remove_file(pyproject).unwrap();
    std::fs::write(tmp.path().join("hatch.toml"), "[envs.docs]\n").unwrap();
    assert!(hatch_envs_with(tmp.path(), missing, timeout, &Default::default()).is_err());
}

#[test]
#[cfg(unix)]
fn listing_hatch_environments_gives_up_after_the_timeout() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("hatch.toml"), "").unwrap();
    // Stuck installing an environment plugin, say.
    let hatch = tmp.path().join("hatch");
    std::fs::write(&hatch, "#!/bin/sh\nsleep 30\n").unwrap();
    std::fs::set_permissions(&hatch, std::fs::Permissions::from_mode(0o755)).unwrap();
    let which = |tool: &str| (tool == "hatch").then(|| hatch.clone());
    let started = std::time::Instant::now();
    let err =
        crate::python::hatch_envs_with(tmp.path(), which, Duration::from_millis(300), &Default::default()).unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::TimedOut, "{}", err.message);
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
#[cfg(unix)]
fn hatch_creates_the_selected_environment_on_the_base_interpreter() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let project = tmp.path().join("shop");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(project.join("hatch.toml"), "").unwrap();
    let storage = tmp.path().join("data/env/virtual/shop/abcdefgh");
    std::fs::create_dir_all(&storage).unwrap();
    let python = tmp.path().join("python");
    std::fs::write(&python, "#!/bin/sh\necho 'Python 3.12.1'\n").unwrap();
    std::fs::set_permissions(&python, std::fs::Permissions::from_mode(0o755)).unwrap();
    // `env create <name>` builds the environment with $HATCH_PYTHON in Hatch's data directory (the
    // default one is named after the project); `--env <name> run` installs what it lacks and runs in it.
    let hatch = tmp.path().join("hatch");
    std::fs::write(
        &hatch,
        format!(
            "#!/bin/sh\nwhile [ \"${{1#--}}\" != \"$1\" ]; do [ \"$1\" = --env ] && {{ name=$2; shift; }}; shift; done\n\
             [ \"$1 $2\" = 'env create' ] && name=$3\n\
             [ \"$1 $2\" = 'env find' ] && name=$4\nhome='{storage}'/$name\n\
             [ \"$name\" = default ] && home='{storage}'/shop\n\
             [ \"$name\" = docs ] && home='{outside}'\n\
             [ \"$1 $2\" = 'env find' ] && {{ echo \"$home\"; exit 0; }}\n\
             if [ \"$1\" = run ]; then echo 'Syncing dependencies'; : > \"$home/synced\"; echo \"$home\"; exit 0; fi\n\
             [ \"$1 $2\" = 'env create' ] || exit 2\necho \"$name\" >> '{storage}'/created\n[ -d \"$home\" ] && exit 0\n\
             mkdir -p \"$home/bin\"\ncp \"$HATCH_PYTHON\" \"$home/bin/python\"\n\
             echo 'version = 3.12.1' > \"$home/pyvenv.cfg\"\necho \"Creating environment: $name\"\n",
            storage = storage.display(),
            outside = tmp.path().join("custom docs").display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&hatch, std::fs::Permissions::from_mode(0o755)).unwrap();
    let which = |tool: &str| (tool == "hatch").then(|| hatch.clone());
    let create = |env: &str| {
        crate::python::create_venv_with(
            crate::python::VenvTool::Hatch,
            &python,
            &project.join(env),
            false,
            false,
            which,
            &Default::default(),
            &|_| {},
        )
    };
    let sdk = create("default").unwrap();
    assert_eq!(&*sdk.path, storage.join("shop/bin/python").as_path());
    assert_eq!((sdk.name.as_str(), sdk.source.as_str()), ("Python 3.12 (Hatch: shop)", "hatch"));
    let docs = create("docs").unwrap();
    assert_eq!((docs.name.as_str(), docs.source.as_str()), ("Python 3.12 (Hatch: shop:docs)", "hatch"));
    assert!(tmp.path().join("custom docs/synced").is_file());
    // Hatch keeps an existing environment whatever `HATCH_PYTHON` says: one on another Python
    // version is refused before anything runs, rather than reported as created.
    std::fs::write(tmp.path().join("custom docs/pyvenv.cfg"), "version = 3.11.4\n").unwrap();
    let err = create("docs").unwrap_err();
    assert!(err.message.contains("Python 3.11 environment, not Python 3.12"), "{}", err.message);
    assert!(err.message.contains("hatch env remove docs"), "{}", err.message);
    assert_eq!(std::fs::read_to_string(storage.join("created")).unwrap(), "default\ndocs\n");
}

#[test]
fn neutral_dir_is_fresh_and_empty() {
    let a = crate::python::neutral_dir().unwrap();
    let b = crate::python::neutral_dir().unwrap();
    assert_ne!(a.path(), b.path());
    assert_eq!(std::fs::read_dir(a.path()).unwrap().count(), 0);
}

#[test]
fn relative_requirements_resolve_against_the_project() {
    use crate::python::resolve_requirement;
    let root = Path::new("/work/app");
    assert_eq!(resolve_requirement("requests==2.0", Some(root)).unwrap(), "requests==2.0");
    assert_eq!(resolve_requirement("./pkg", Some(root)).unwrap(), root.join("./pkg").to_string_lossy());
    assert_eq!(resolve_requirement(".[dev]", Some(root)).unwrap(), root.join(".[dev]").to_string_lossy());
    assert!(resolve_requirement("../lib", None).is_err());
    let home = dirs::home_dir().unwrap();
    assert_eq!(resolve_requirement("~/lib", Some(root)).unwrap(), home.join("lib").to_string_lossy());
}

#[test]
fn uv_packages_use_the_selected_venv_even_when_uv_is_off_path() {
    use crate::python::{installer_with, pip_command};
    let tmp = tempfile::tempdir().unwrap();
    let python = fake_venv(tmp.path(), "my env");
    std::fs::write(tmp.path().join("my env/pyvenv.cfg"), "uv = 0.9.0\r\nversion_info = 3.13\r\n").unwrap();
    let bin = tmp.path().join("uv tools");
    std::fs::create_dir(&bin).unwrap();
    let uv = bin.join(exe("uv"));
    std::fs::write(&uv, "").unwrap();
    #[cfg(unix)]
    working_python(&uv);

    let installer = installer_with(&python, None, [bin]).unwrap();
    for sub in ["list", "install", "uninstall"] {
        let (program, args) = pip_command(&python, &installer, &[sub]);
        assert_eq!(program, uv);
        assert_eq!(args, ["pip", sub, "--python", python.to_str().unwrap()]);
    }
    assert!(installer_with(&python, None, []).is_err());
}

#[test]
fn uv_in_the_base_conda_env_is_found_off_path() {
    use crate::python::{Installer, base_scripts_dir, installer_with};
    let tmp = tempfile::tempdir().unwrap();
    // On Windows the interpreter is in the environment's folder, above its `Scripts`.
    let env = tmp.path().join("envs/comfyenv");
    let scripts = env.join(bin_dir());
    let home = if cfg!(windows) { env } else { scripts.clone() };
    std::fs::create_dir_all(&scripts).unwrap();
    let uv = scripts.join(exe("uv"));
    std::fs::write(&uv, "").unwrap();
    #[cfg(unix)]
    working_python(&uv);
    let python = fake_venv(tmp.path(), ".venv");
    std::fs::write(tmp.path().join(".venv/pyvenv.cfg"), format!("home = {}\nuv = 0.13.15\n", home.display())).unwrap();

    let found = installer_with(&python, None, base_scripts_dir(&python));
    assert!(matches!(found, Ok(Installer::Uv(found)) if found == uv));
    // The environment's own interpreter.
    assert_eq!(base_scripts_dir(&home.join(exe("python"))), Some(scripts));
}

#[test]
#[cfg(unix)]
fn uv_created_venvs_use_uv_and_others_keep_pip() {
    use crate::python::{Installer, installer_with};
    let tmp = tempfile::tempdir().unwrap();
    let python = fake_venv(tmp.path(), ".venv");
    working_python(&python);
    std::fs::write(&python, "#!/bin/sh\necho pip\n").unwrap();
    let uv = tmp.path().join("uv");
    // uv on PATH does not replace the pip of a venv uv did not create.
    assert!(matches!(installer_with(&python, Some(uv.clone()), []), Ok(Installer::Pip)));
    assert!(matches!(installer_with(&python, None, []), Ok(Installer::Pip)));
    std::fs::write(tmp.path().join(".venv/pyvenv.cfg"), "uv = 0.9.0\n").unwrap();
    working_python(&uv);
    assert!(matches!(installer_with(&python, None, [tmp.path().to_owned()]), Ok(Installer::Uv(_))));
    assert!(matches!(installer_with(&python, Some(uv.clone()), []), Ok(Installer::Uv(_))));
}

#[test]
fn editable_installs_put_e_right_before_the_path() {
    use crate::python::{Installer, install_args, pip_command};
    let python = Path::new("/env/bin/python");
    let sub = install_args("/work/lib", false, true);
    let (program, args) = pip_command(python, &Installer::Pip, &sub);
    assert_eq!(program, python);
    assert_eq!(args, ["-m", "pip", "install", "-e", "/work/lib", "--disable-pip-version-check"]);
    let (program, args) = pip_command(python, &Installer::Uv("/bin/uv".into()), &sub);
    assert_eq!(program, Path::new("/bin/uv"));
    assert_eq!(args, ["pip", "install", "--python", "/env/bin/python", "-e", "/work/lib"]);
    assert_eq!(install_args("six", true, false), ["install", "--upgrade", "six"]);
}

#[test]
fn a_missing_local_path_is_reported_before_pip_runs() {
    let root = tempfile::tempdir().unwrap();
    let install = |requirement: &str| {
        crate::python::install_package(
            Path::new("/nonexistent/python"),
            requirement,
            false,
            false,
            Some(root.path()),
            &CancellationToken::new(),
            &|_| {},
        )
        .unwrap_err()
        .to_string()
    };
    assert!(install("./mylib").contains("does not exist"), "{}", install("./mylib"));
    assert!(install("./mylib[dev]").contains("does not exist"));
    // An existing folder gets as far as looking for pip.
    std::fs::create_dir(root.path().join("mylib")).unwrap();
    assert!(!install("./mylib[dev]").contains("does not exist"));
    // A folder whose name has brackets is a folder, not extras.
    std::fs::create_dir(root.path().join("lib[1]")).unwrap();
    assert!(!install("./lib[1]").contains("does not exist"), "{}", install("./lib[1]"));
}

#[test]
fn only_a_local_directory_is_installed_in_editable_mode() {
    let err = crate::python::install_package(
        Path::new("/nonexistent/python"),
        "git+https://github.com/benjaminp/six.git",
        false,
        true,
        None,
        &CancellationToken::new(),
        &|_| {},
    )
    .unwrap_err();
    assert!(err.to_string().contains("editable"), "{err}");
}

#[test]
fn excluded_folders_become_anchored_globs() {
    let mut s = Settings::default();
    s.project_structure.excluded = vec!["build/".into(), " ".into()];
    let globs = s.exclude_globs();
    assert!(globs.contains(&"/build".to_owned()));
    assert_eq!(globs.len(), s.file_excludes().len() + 1);
}

/// Prints what this machine has installed.
#[test]
#[ignore]
fn detect_on_this_machine() {
    for kind in [
        crate::SdkKind::Python,
        crate::SdkKind::Node,
        crate::SdkKind::PackageManager,
        crate::SdkKind::Rust,
        crate::SdkKind::Go,
    ] {
        let t = std::time::Instant::now();
        let found = crate::detect(kind, Some(Path::new(env!("CARGO_MANIFEST_DIR"))));
        eprintln!("{kind:?} ({} ms)", t.elapsed().as_millis());
        for sdk in found {
            eprintln!("  {} {:?} [{}] {}", sdk.name, sdk.version, sdk.source, sdk.path.display());
        }
    }
}

#[test]
fn custom_tool_path_replaces_the_command() {
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.tools.insert("elixir-ls".into(), ide_core::settings::ToolSettings { path: "tools/ls/language_server.sh".into() });
    s.tools.insert("zls".into(), ide_core::settings::ToolSettings { path: "  ".into() });
    let mut cfg = server("elixir-ls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(Path::new(&cfg.command), tmp.path().join("tools/ls/language_server.sh"));
    // A blank path keeps auto-detection.
    let mut cfg = server("zls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(cfg.command, "zls");
}

/// A server picked from a Node.js installation (nvm's `bin/tsc`, `bin/npx`) is a
/// `#!/usr/bin/env node` script: it runs on that installation's Node, ahead of the
/// project's Node.js interpreter.
#[test]
fn a_server_chosen_from_a_node_installation_runs_on_that_node() {
    let tmp = tempfile::tempdir().unwrap();
    let v26 = tmp.path().join("nvm/versions/node/v26.4.0/bin");
    let v20 = tmp.path().join("node20/bin");
    for dir in [&v26, &v20] {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join(exe("node")), "").unwrap();
    }
    std::fs::write(v26.join("tsc"), "#!/usr/bin/env node\n").unwrap();
    let mut s = Settings::default();
    s.languages.node.interpreter = v20.join(exe("node")).to_string_lossy().into_owned();
    s.tools.insert(
        "typescript-language-server".into(),
        ide_core::settings::ToolSettings { path: v26.join("tsc").to_string_lossy().into_owned() },
    );
    let mut cfg = server("typescript-language-server");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    let path: Vec<std::path::PathBuf> = std::env::split_paths(&cfg.env["PATH"]).collect();
    assert_eq!(path[..2], [v26.clone(), v20.clone()]);

    // Elsewhere, the project's Node.js interpreter comes first.
    s.tools.insert(
        "typescript-language-server".into(),
        ide_core::settings::ToolSettings { path: tmp.path().join("tools/tsc").to_string_lossy().into_owned() },
    );
    let mut cfg = server("typescript-language-server");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(std::env::split_paths(&cfg.env["PATH"]).next(), Some(v20));
}

/// TypeScript 7 (`typescript` 7+, `@typescript/native-preview`) has no tsserver: choosing it
/// runs its native executable's own language server instead of vtsls / typescript-language-server.
#[test]
fn typescript_7_runs_its_own_language_server() {
    let tmp = tempfile::tempdir().unwrap();
    let modules = tmp.path().join("node_modules");
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        arch => arch,
    };
    std::fs::create_dir_all(modules.join("typescript/lib")).unwrap();
    std::fs::write(modules.join("typescript/package.json"), r#"{"name":"typescript","version":"7.0.2"}"#).unwrap();
    let native = modules.join(format!("@typescript/typescript-{os}-{arch}/lib")).join(exe("tsc"));
    std::fs::create_dir_all(native.parent().unwrap()).unwrap();
    std::fs::write(&native, "").unwrap();
    let mut s = Settings::default();
    s.languages.typescript.version = "workspace".into();
    for name in ["vtsls", "typescript-language-server"] {
        let mut cfg = server(name);
        configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
        assert_eq!(Path::new(&cfg.command), native, "{name}");
        assert_eq!(cfg.args, ["--lsp", "--stdio"]);
        assert_eq!(cfg.display_name.as_deref(), Some("TypeScript 7"));
        // The tsserver-based server's options don't apply; JSX prop completion adds a value.
        let options = serde_json::to_value(cfg.initialization_options.as_ref().unwrap()).unwrap();
        for language in ["typescript", "javascript"] {
            assert_eq!(
                options[language],
                serde_json::json!({ "preferences": { "jsxAttributeCompletionStyle": "auto" } })
            );
        }
        assert_eq!(options.as_object().unwrap().len(), 2, "{options}");
    }
    // Picked as a directory (its `lib`, as for older versions), too.
    s.languages.typescript.version = modules.join("typescript/lib").to_string_lossy().into_owned();
    let mut cfg = server("vtsls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(Path::new(&cfg.command), native);

    // TypeScript 6 keeps the tsserver-based server, pointed at it.
    std::fs::write(modules.join("typescript/lib/typescript.js"), "").unwrap();
    std::fs::write(modules.join("typescript/lib/tsserver.js"), "").unwrap();
    s.languages.typescript.version = "workspace".into();
    let mut cfg = server("vtsls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(cfg.command, "vtsls");
}

#[cfg(any(unix, windows))]
#[test]
fn typescript_7_runs_its_own_language_server_from_a_linked_install() {
    let tmp = tempfile::tempdir().unwrap();
    let workspace = tmp.path().join("workspace");
    let workspace_modules = workspace.join("node_modules");
    let store_modules = tmp.path().join("store/node_modules");
    let package = store_modules.join("typescript");
    std::fs::create_dir_all(&workspace_modules).unwrap();
    std::fs::create_dir_all(package.join("lib")).unwrap();
    std::fs::write(package.join("package.json"), r#"{"name":"typescript","version":"7.0.2"}"#).unwrap();
    let link = workspace_modules.join("typescript");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&package, &link).unwrap();
    #[cfg(windows)]
    {
        // pnpm uses a junction on Windows, which does not require symlink privileges.
        let output = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "New-Item -ItemType Junction -Path $env:OPENIDEA_TEST_JUNCTION -Target $env:OPENIDEA_TEST_TARGET -ErrorAction Stop | Out-Null",
            ])
            .env("OPENIDEA_TEST_JUNCTION", &link)
            .env("OPENIDEA_TEST_TARGET", &package)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }

    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        arch => arch,
    };
    let native = store_modules.join(format!("@typescript/typescript-{os}-{arch}/lib")).join(exe("tsc"));
    std::fs::create_dir_all(native.parent().unwrap()).unwrap();
    std::fs::write(&native, "").unwrap();

    let mut s = Settings::default();
    s.languages.typescript.version = "workspace".into();
    let mut cfg = server("vtsls");
    configure_server(&mut cfg, &workspace, &workspace, &s);
    assert_eq!(Path::new(&cfg.command), ide_core::canonicalize(&native).unwrap());
    assert_eq!(cfg.args, ["--lsp", "--stdio"]);
}

#[test]
fn the_godot_setting_applies_to_server_debugger_and_run_configurations() {
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.tools.insert("godot".into(), ide_core::settings::ToolSettings { path: "~/Godot/godot".into() });
    let expected = crate::home_dir().unwrap().join("Godot/godot");
    assert_eq!(crate::apply::tool_command(tmp.path(), &s, "godot"), Some(expected.clone()));
    let mut cfg = LanguageServerConfig { command: "godot".into(), ..server("godot") };
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(Path::new(&cfg.command), expected);
    let mut run = RunConfig {
        id: "godot:project".into(),
        name: "Godot Project".into(),
        kind: "godot".into(),
        command: "godot".into(),
        args: vec!["--path".into(), ".".into()],
        cwd: None,
        env: BTreeMap::new(),
        detected: true,
        is_test: false,
        debug_adapter: Some("godot".into()),
        allow_parallel: false,
        extras: Default::default(),
    };
    apply_to_run_configs(std::slice::from_mut(&mut run), tmp.path(), &s);
    assert_eq!(Path::new(&run.command), expected);
    // Other commands keep their name without a setting.
    assert_eq!(crate::apply::tool_command(tmp.path(), &s, "zls"), None);
}

#[test]
fn the_flutter_sdk_setting_picks_flutter_and_dart_for_server_and_run_configurations() {
    let tmp = tempfile::tempdir().unwrap();
    let sdk = tmp.path().join("flutter");
    let run = |command: &str| RunConfig {
        id: "dart:pub get".into(),
        name: "pub get".into(),
        kind: "dart-command".into(),
        command: command.into(),
        args: vec!["pub".into(), "get".into()],
        cwd: None,
        env: BTreeMap::new(),
        detected: true,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    // No setting: the names stay for the search path.
    let mut s = Settings::default();
    let mut plain = run("flutter");
    apply_to_run_configs(std::slice::from_mut(&mut plain), tmp.path(), &s);
    assert_eq!(plain.command, "flutter");
    assert_eq!(crate::apply::tool_command(tmp.path(), &s, "dart"), None);

    // A project-relative SDK: `bin/flutter`, and `bin/dart` until the Dart SDK is unpacked.
    s.languages.flutter.sdk = "flutter".into();
    let flutter = sdk.join("bin").join(if cfg!(windows) { "flutter.bat" } else { "flutter" });
    let wrapper = sdk.join("bin").join(if cfg!(windows) { "dart.bat" } else { "dart" });
    assert_eq!(crate::apply::tool_command(tmp.path(), &s, "dart"), Some(wrapper));
    let dart = sdk.join("bin/cache/dart-sdk/bin").join(exe("dart"));
    std::fs::create_dir_all(dart.parent().unwrap()).unwrap();
    std::fs::write(&dart, "").unwrap();
    let mut cfg = server("dart");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(Path::new(&cfg.command), dart);

    let mut configs = [run("flutter"), run("dart"), run("/usr/bin/flutter")];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    assert_eq!(Path::new(&configs[0].command), flutter);
    assert_eq!(Path::new(&configs[1].command), dart);
    assert_eq!(configs[2].command, "/usr/bin/flutter");
    // Saved configurations keep the bare name.
    assert_eq!(crate::apply::without_derived(&configs[0], tmp.path(), &s).command, "flutter");
    // An explicit tool path still wins.
    let explicit = tmp.path().join("opt").join("dart");
    s.tools.insert("dart".into(), ide_core::settings::ToolSettings { path: explicit.to_string_lossy().into_owned() });
    assert_eq!(crate::apply::tool_command(tmp.path(), &s, "dart"), Some(explicit));
}

#[test]
fn python_library_paths_are_parsed_and_deduplicated() {
    let tmp = tempfile::tempdir().unwrap();
    let stdlib = tmp.path().join("lib/python3.12");
    let site = stdlib.join("site-packages");
    std::fs::create_dir_all(&site).unwrap();
    let json = serde_json::to_string(&[Some(&stdlib), Some(&stdlib), Some(&site), None]).unwrap();
    let paths = crate::libraries::parse_python_paths(&format!("warning: something\n{json}"));
    assert_eq!(paths.len(), 3);
    let roots = crate::libraries::library_roots([paths, vec![tmp.path().join("gone")]].concat());
    assert_eq!(roots.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), ["python3.12", "site-packages"]);
    assert!(crate::libraries::parse_python_paths("not json").is_empty());
}

#[test]
fn python_probe_version_ignores_other_output_and_needs_a_version_line() {
    let stdlib = r#"["/usr/lib/python3.12", null]"#;
    let sys_path = r#"["/usr/lib/python3.12/site-packages"]"#;
    let out = format!("Python 2.7.18\nwarning: something\n{stdlib}\n{sys_path}\nPython 3.12.3\n");
    assert_eq!(crate::libraries::python_probe_version(&out).as_deref(), Some("3.12.3"));
    assert_eq!(
        crate::libraries::python_library_paths(&out, &[]),
        [
            std::path::PathBuf::from("/usr/lib/python3.12"),
            std::path::PathBuf::from("/usr/lib/python3.12/site-packages"),
        ]
    );
    // A later line that is not a version does not shadow the probe's own line.
    let noisy = format!("{stdlib}\n{sys_path}\nPython 3.12.3\nPython model loaded\n");
    assert_eq!(crate::libraries::python_probe_version(&noisy).as_deref(), Some("3.12.3"));
    // Missing or malformed version lines make the caller fall back to `--version`.
    for out in [format!("{stdlib}\n{sys_path}\n"), "Python \nPython 3.12\nPython 3.12.3rc1\n".to_owned()] {
        assert_eq!(crate::libraries::python_probe_version(&out), None, "{out:?}");
    }
}

#[test]
fn python_libraries_include_the_other_folders_on_sys_path() {
    // Ubuntu's /usr/bin/python3: `purelib` is the empty /usr/local dist-packages; apt's packages
    // and the user's site-packages are only on `sys.path` (#6042).
    let project = std::path::PathBuf::from("/home/u/app");
    let sysconfig =
        r#"["/usr/lib/python3.12", "/usr/lib/python3.12", "/usr/local/lib/python3.12/dist-packages", null]"#;
    let sys_path = r#"["/usr/lib/python312.zip", "/usr/lib/python3.12", "/usr/lib/python3.12/lib-dynload", "/home/u/.local/lib/python3.12/site-packages", "/home/u/app/src", "/usr/lib/python3/dist-packages"]"#;
    let paths = crate::libraries::python_library_paths(&format!("{sysconfig}\n{sys_path}\n"), &[project]);
    let paths: Vec<_> = paths.iter().map(|p| p.to_string_lossy().into_owned()).collect();
    assert_eq!(
        paths,
        [
            "/usr/lib/python3.12",
            "/usr/lib/python3.12",
            "/usr/local/lib/python3.12/dist-packages",
            "/usr/lib/python312.zip",
            "/usr/lib/python3.12",
            "/usr/lib/python3.12/lib-dynload",
            "/home/u/.local/lib/python3.12/site-packages",
            "/usr/lib/python3/dist-packages",
        ]
    );
}

#[test]
fn no_libraries_without_an_interpreter() {
    let tmp = tempfile::tempdir().unwrap();
    assert!(crate::libraries::project_libraries(tmp.path(), &Settings::default(), &[]).is_empty());
}

#[test]
fn node_libraries_list_direct_dependencies_and_core_typings() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    std::fs::write(
        root.join("package.json"),
        r#"{"dependencies":{"react":"^18","@scope/ui":"1"},"devDependencies":{"vitest":"2","react":"^18"}}"#,
    )
    .unwrap();
    for dir in ["react", "@scope/ui", "@types/node", "transitive"] {
        std::fs::create_dir_all(root.join("node_modules").join(dir)).unwrap();
    }
    #[cfg(unix)]
    {
        let package = root.join("node_modules/.pnpm/@scope+ui@1/node_modules/@scope/ui");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::remove_dir(root.join("node_modules/@scope/ui")).unwrap();
        std::os::unix::fs::symlink(package, root.join("node_modules/@scope/ui")).unwrap();
    }
    let groups = crate::libraries::node_libraries(root, None);
    let summary: Vec<(&str, &str, Vec<&str>)> = groups
        .iter()
        .map(|g| (g.name.as_str(), g.kind.as_str(), g.roots.iter().map(|r| r.name.as_str()).collect()))
        .collect();
    assert_eq!(
        summary,
        [
            ("Node.js Core", "nodeCore", vec!["@types/node"]),
            ("node_modules", "nodeModules", vec!["@scope/ui", "react"])
        ]
    );
    assert_eq!(crate::libraries::package_dependencies("{"), Vec::<String>::new());
}

#[test]
fn libraries_include_nested_packages_and_refresh_after_install() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    for dir in ["", "packages/web", "packages/api", "node_modules/ignored", "target/ignored"] {
        let package = root.join(dir);
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(package.join("package.json"), r#"{"dependencies":{"dep":"1"}}"#).unwrap();
    }
    let settings = Settings::default();
    assert!(crate::libraries::project_libraries(root, &settings, &[]).is_empty());
    for dir in ["packages/web", "packages/api", "node_modules/ignored", "target/ignored"] {
        std::fs::create_dir_all(root.join(dir).join("node_modules/dep")).unwrap();
    }
    let groups = crate::libraries::project_libraries(root, &settings, &[]);
    let node = groups.iter().find(|g| g.kind == "nodeModules").expect("nested packages after install");
    assert_eq!(node.roots.len(), 2);
    assert!(node.roots.iter().all(|r| r.path.starts_with(root.join("packages"))));
    std::fs::remove_dir(root.join("packages/web/node_modules/dep")).unwrap();
    std::fs::create_dir_all(root.join("node_modules/dep")).unwrap();
    let groups = crate::libraries::project_libraries(root, &settings, &[]);
    let node = groups.iter().find(|g| g.kind == "nodeModules").unwrap();
    assert_eq!(node.roots.len(), 2, "hoisted dependencies are shared across members");
}

#[test]
fn libraries_skip_a_walk_that_starts_in_a_skipped_folder() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    std::fs::create_dir_all(root.join("node_modules/dep")).unwrap();
    std::fs::write(root.join("package.json"), r#"{"dependencies":{"dep":"1"}}"#).unwrap();
    let skip_dir = |dir: &Path| dir == root;
    let groups = crate::libraries::project_libraries_stream(
        root,
        &Settings::default(),
        &[],
        &skip_dir,
        &ide_core::CancellationToken::new(),
        &|_| {},
    );
    assert!(!groups.iter().flat_map(|g| &g.roots).any(|r| r.path.0.starts_with(root)), "{groups:?}");
}

#[test]
fn libraries_skip_workspace_members_in_skipped_folders() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    std::fs::write(root.join("package.json"), r#"{"workspaces":["packages/*","scratch/*"]}"#).unwrap();
    for dir in ["packages/app", "scratch/clone"] {
        let package = root.join(dir);
        std::fs::create_dir_all(package.join("node_modules/dep")).unwrap();
        std::fs::write(package.join("package.json"), r#"{"dependencies":{"dep":"1"}}"#).unwrap();
    }
    let scratch = root.join("scratch");
    let skip_dir = |dir: &Path| dir.starts_with(&scratch);
    let groups = crate::libraries::project_libraries_stream(
        root,
        &Settings::default(),
        &[],
        &skip_dir,
        &ide_core::CancellationToken::new(),
        &|_| {},
    );
    let paths: Vec<_> = groups.iter().flat_map(|g| &g.roots).map(|r| r.path.0.clone()).collect();
    assert!(paths.contains(&root.join("packages/app/node_modules/dep")), "{paths:?}");
    assert!(!paths.iter().any(|p| p.starts_with(&scratch)), "{paths:?}");
}

#[test]
fn cargo_metadata_lists_registry_and_non_workspace_path_dependencies() {
    let tmp = tempfile::tempdir().unwrap();
    let serde = tmp.path().join("registry/src/index/serde-1.0.200");
    let json = serde_json::json!({ "packages": [
        { "name": "app", "id": "app", "version": "0.1.0", "source": null, "manifest_path": tmp.path().join("Cargo.toml") },
        { "name": "serde", "version": "1.0.200", "source": "registry+https://github.com/rust-lang/crates.io-index",
          "manifest_path": serde.join("Cargo.toml") },
        { "name": "local", "id": "local", "version": "0.2.0", "source": null,
          "manifest_path": tmp.path().join("local/Cargo.toml") },
    ], "workspace_members": ["app"]});
    assert_eq!(
        crate::libraries::parse_cargo_metadata(&json.to_string()).unwrap(),
        [("local 0.2.0".to_owned(), tmp.path().join("local")), ("serde 1.0.200".to_owned(), serde),]
    );
    assert!(crate::libraries::parse_cargo_metadata("error: no Cargo.toml").is_none());
}

#[test]
fn cargo_path_dependencies_inside_the_project_are_not_libraries() {
    let tmp = tempfile::tempdir().unwrap();
    let project = tmp.path().canonicalize().unwrap();
    let roots = vec![
        ("vpn-core 0.3.37".to_owned(), project.clone()),
        ("sibling 0.1.0".to_owned(), project.join("crates/sibling")),
        ("serde 1.0.200".to_owned(), project.parent().unwrap().join("registry/serde-1.0.200")),
        ("vendored 1.0.0".to_owned(), project.join("vendor/vendored")),
        ("other 0.1.0".to_owned(), std::path::PathBuf::from(format!("{}-other", project.display()))),
    ];
    let kept = crate::libraries::outside_project(roots, &project);
    let names: Vec<_> = kept.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(names, ["serde 1.0.200", "vendored 1.0.0", "other 0.1.0"]);
}

#[test]
fn go_modules_skip_the_main_module_and_missing_downloads() {
    let out = r#"{"Path":"example.com/app","Main":true,"Dir":"/p"}
{"Path":"golang.org/x/text","Version":"v0.14.0","Dir":"/gopath/pkg/mod/golang.org/x/text@v0.14.0"}
{"Path":"example.com/missing","Version":"v1.0.0","Error":{"Err":"module lookup disabled"}}"#;
    assert_eq!(
        crate::libraries::parse_go_modules(out, std::path::Path::new("/p")),
        [(
            "golang.org/x/text@v0.14.0".to_owned(),
            std::path::PathBuf::from("/gopath/pkg/mod/golang.org/x/text@v0.14.0")
        )]
    );
}

#[test]
fn go_modules_skip_module_sources_inside_the_project() {
    let out = r#"{"Path":"example.com/app","Main":true,"Dir":"/p/app"}
{"Path":"example.com/local","Version":"v0.0.0","Dir":"/p/local"}
{"Path":"example.com/vendored","Version":"v0.0.0","Dir":"/p/vendor/vendored"}
{"Path":"example.com/outside","Version":"v1.0.0","Dir":"/other/outside"}
{"Path":"golang.org/x/text","Version":"v0.14.0","Dir":"/gopath/pkg/mod/golang.org/x/text@v0.14.0"}"#;
    assert_eq!(
        crate::libraries::parse_go_modules(out, std::path::Path::new("/p")),
        [
            ("example.com/vendored@v0.0.0".to_owned(), std::path::PathBuf::from("/p/vendor/vendored")),
            ("example.com/outside@v1.0.0".to_owned(), std::path::PathBuf::from("/other/outside")),
            (
                "golang.org/x/text@v0.14.0".to_owned(),
                std::path::PathBuf::from("/gopath/pkg/mod/golang.org/x/text@v0.14.0")
            ),
        ]
    );
    // Opened from a root that does not contain it: the same folder is a library again.
    assert!(
        crate::libraries::parse_go_modules(
            r#"{"Path":"example.com/local","Version":"v0.0.0","Dir":"/p/local"}"#,
            std::path::Path::new("/p/app")
        )
        .iter()
        .any(|(name, _)| name == "example.com/local@v0.0.0")
    );
}

#[test]
fn build_zig_zon_dependencies_are_parsed() {
    let zon = r#"// the manifest is a Zig struct literal
.{
    .name = .app,
    .version = "0.1.0",
    .fingerprint = 0x348e9ddfb4b9e03c,
    .dependencies = .{
        .zap = .{ .url = "https://example.com/zap.tar.gz", .hash = "zap-0.1.0-AAA" },
        .@"weird name" = .{
            .url = "https://example.com/w.tar.gz",
            .hash = "weird-2.0.0-BBB",
            .lazy = true,
        },
        .shared = .{ .path = "../shared" },
    },
    .paths = .{ "build.zig", "src" },
}
"#;
    assert_eq!(
        crate::zig::zon_dependencies(zon),
        [
            crate::zig::ZonDependency {
                name: "zap".into(),
                hash: Some("zap-0.1.0-AAA".into()),
                path: None,
                lazy: false
            },
            crate::zig::ZonDependency {
                name: "weird name".into(),
                hash: Some("weird-2.0.0-BBB".into()),
                path: None,
                lazy: true
            },
            crate::zig::ZonDependency {
                name: "shared".into(),
                hash: None,
                path: Some("../shared".into()),
                lazy: false
            },
        ]
    );
    assert!(crate::zig::zon_dependencies(".{ .name = .app, .dependencies = .{} }").is_empty());
    assert!(crate::zig::zon_dependencies(".{ .name = .app }").is_empty());
    assert!(crate::zig::zon_dependencies("{ broken").is_empty());
    assert_eq!(
        crate::zig::zon_string_field(".{ .name = .probe_pkg, .version = \"0.1.0\" }", "name").as_deref(),
        Some("probe_pkg")
    );
}

#[test]
fn zig_env_is_parsed_from_json_and_struct_literals() {
    let env = crate::zig::parse_zig_env(
        r#"{"zig_exe":"/opt/zig/zig","lib_dir":"/opt/zig/lib","std_dir":"/opt/zig/lib/std","global_cache_dir":"/home/u/.cache/zig","version":"0.14.1"}"#,
    )
    .unwrap();
    assert_eq!(env.std_sources().as_deref(), Some(std::path::Path::new("/opt/zig/lib/std")));
    assert_eq!(env.global_cache_dir.as_deref(), Some(std::path::Path::new("/home/u/.cache/zig")));

    // Zig ≥ 0.15 prints a struct literal; a relative std_dir resolves against the install dir.
    let env = crate::zig::parse_zig_env(
        r#".{
    .zig_exe = "/opt/zig/zig",
    .lib_dir = "/opt/zig/lib",
    .std_dir = "lib/std",
    .global_cache_dir = "/home/u/.cache/zig",
    .version = "0.16.0",
    .target = "aarch64-macos",
    .env = .{ .ZIG_GLOBAL_CACHE_DIR = null, .HOME = "/home/u" },
}"#,
    )
    .unwrap();
    assert_eq!(env.std_sources().as_deref(), Some(std::path::Path::new("/opt/zig/lib/std")));
    assert_eq!(env.version.as_deref(), Some("0.16.0"));
    assert_eq!(env.global_cache_dir.as_deref(), Some(std::path::Path::new("/home/u/.cache/zig")));
    assert!(crate::zig::parse_zig_env("error: nothing").is_none());
}

#[test]
fn jdk_library_lists_modules_under_full_name() {
    use std::io::Write;
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("temurin-21.jdk/Contents/Home");
    std::fs::create_dir_all(&home).unwrap();

    // The SDK keeps its full name (`< temurin-21 >`), resolved from the home folder.
    assert_eq!(crate::libraries::jdk_name(&home).as_deref(), Some("temurin-21"));
    assert_eq!(crate::libraries::jdk_name(&tmp.path().join("jdk-17")).as_deref(), Some("jdk-17"));

    // No sources archive: the JDK home stays browsable.
    let group = crate::libraries::jdk_library(&crate::java::Jdk { major: 21, home: home.clone() }).unwrap();
    assert_eq!((group.name.as_str(), group.kind.as_str()), ("temurin-21", "jdk"));
    assert_eq!(group.roots.len(), 1);
    assert_eq!(group.roots[0].path, ide_core::IpcPath::from(home.clone()));

    // With sources, each top-level module is a direct root - no home / src.zip container rows.
    std::fs::create_dir_all(home.join("lib")).unwrap();
    let src = home.join("lib/src.zip");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&src).unwrap());
    for entry in ["java.base/java/lang/Object.java", "java.se/module-info.java", "java.desktop/java/awt/Button.java"] {
        zip.start_file(entry, zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(b"// source").unwrap();
    }
    zip.finish().unwrap();

    let group = crate::libraries::jdk_library(&crate::java::Jdk { major: 21, home: home.clone() }).unwrap();
    assert_eq!(group.name, "temurin-21");
    assert_eq!(group.roots.len(), 3, "one root per module, sorted by name");
    let names: Vec<_> = group.roots.iter().map(|r| r.name.as_str()).collect();
    assert_eq!(names, ["java.base", "java.desktop", "java.se"]);
    assert_eq!(group.roots[0].path, ide_core::IpcPath::from(ide_vfs::archive_entry_path(&src, "java.base")));

    // Java 8's src.zip top level is package folders (no modules); name still comes from the home.
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&src).unwrap());
    for entry in ["java/lang/Object.java", "javax/crypto/AES.java"] {
        zip.start_file(entry, zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(b"// source").unwrap();
    }
    zip.finish().unwrap();
    let group = crate::libraries::jdk_library(&crate::java::Jdk { major: 8, home: home.clone() }).unwrap();
    assert_eq!(group.name, "temurin-21");
    assert_eq!(group.roots.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), ["java", "javax"]);
}

#[test]
fn jdk_library_is_named_like_idea_with_its_version_and_home() {
    use crate::libraries::jdk_suggested_name as name;
    let release =
        |implementor: &str, version: &str| format!("IMPLEMENTOR=\"{implementor}\"\nJAVA_VERSION=\"{version}\"\n");
    assert_eq!(name(&release("Eclipse Adoptium", "17.0.9")).as_deref(), Some("temurin-17"));
    assert_eq!(name(&release("Amazon.com Inc.", "1.8.0_392")).as_deref(), Some("corretto-1.8"));
    assert_eq!(name(&release("Azul Systems, Inc.", "21.0.2")).as_deref(), Some("azul-21"));
    assert_eq!(name(&release("Oracle Corporation", "22")).as_deref(), Some("openjdk-22"));
    assert_eq!(
        name(&format!("{}BUILD_TYPE=\"commercial\"\n", release("Oracle Corporation", "21.0.1"))).as_deref(),
        Some("oracle-21")
    );
    assert_eq!(
        name(&format!(
            "{}IMPLEMENTOR_VERSION=\"IBM Semeru Runtime Open Edition\"\n",
            release("IBM Corporation", "17.0.8")
        ))
        .as_deref(),
        Some("semeru-17")
    );
    assert_eq!(name(&release("Acme", "17.0.9")), None);
    assert_eq!(name("IMPLEMENTOR=\"Eclipse Adoptium\"\n"), None);

    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("jdk-17.0.9+9");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(
        home.join("release"),
        "IMPLEMENTOR=\"Eclipse Adoptium\"\nJAVA_VERSION=\"17.0.9\"\nJAVA_RUNTIME_VERSION=\"17.0.9+9\"\n",
    )
    .unwrap();
    let g = crate::libraries::jdk_library(&crate::java::Jdk { major: 17, home: home.clone() }).unwrap();
    assert_eq!((g.name.as_str(), g.detail.as_deref()), ("temurin-17", Some("17.0.9+9")));
    assert_eq!(g.note, Some(home.display().to_string()));

    // An unknown vendor keeps the folder name.
    std::fs::write(home.join("release"), "IMPLEMENTOR=\"Acme\"\nJAVA_VERSION=\"17.0.9\"\n").unwrap();
    let g = crate::libraries::jdk_library(&crate::java::Jdk { major: 17, home }).unwrap();
    assert_eq!((g.name.as_str(), g.detail.as_deref()), ("jdk-17.0.9+9", Some("17.0.9")));
}

#[test]
fn build_dependencies_resolve_to_local_jars() {
    use crate::libraries::{BuildDependency, dependency_libraries};
    let tmp = tempfile::tempdir().unwrap();
    let (m2, gradle) = (tmp.path().join("m2"), tmp.path().join("gradle"));
    let touch = |p: std::path::PathBuf| {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, "").unwrap();
        p
    };
    let guava = touch(m2.join("com/google/guava/guava/33.0/guava-33.0.jar"));
    touch(m2.join("com/google/guava/guava/33.0/guava-33.0-sources.jar"));
    let junit = touch(m2.join("junit/junit/4.13/junit-4.13.jar"));
    let files = gradle.join("caches/modules-2/files-2.1/org.slf4j/slf4j-api/2.0.9");
    let slf4j = touch(files.join("a1b2/slf4j-api-2.0.9.jar"));
    touch(files.join("c3d4/slf4j-api-2.0.9-sources.jar"));
    let dep = |gradle: bool, g: &str, a: &str, v: &str| BuildDependency {
        gradle,
        group: g.into(),
        artifact: a.into(),
        version: v.into(),
    };
    let deps = [
        dep(false, "junit", "junit", "4.13"),
        dep(false, "com.google.guava", "guava", "33.0"),
        dep(false, "com.google.guava", "guava", "33.0"),
        dep(true, "org.slf4j", "slf4j-api", "2.0.9"),
        dep(false, "missing", "nope", "1.0"),
        dep(false, "..", "evil", "1"),
    ];
    let groups = dependency_libraries(&deps, Some(&m2), Some(&gradle));
    let shown: Vec<(&str, &str, &str)> =
        groups.iter().map(|g| (g.name.as_str(), g.kind.as_str(), g.roots[0].name.as_str())).collect();
    assert_eq!(
        shown,
        [
            ("Maven: com.google.guava:guava:33.0", "maven", "guava-33.0.jar"),
            ("Maven: junit:junit:4.13", "maven", "junit-4.13.jar"),
            ("Gradle: org.slf4j:slf4j-api:2.0.9", "gradle", "slf4j-api-2.0.9.jar"),
        ]
    );
    assert_eq!(groups[0].roots[0].path, ide_core::IpcPath::from(ide_vfs::archive_root(&guava)));
    assert_eq!(groups[1].roots[0].path, ide_core::IpcPath::from(ide_vfs::archive_root(&junit)));
    assert_eq!(groups[2].roots[0].path, ide_core::IpcPath::from(ide_vfs::archive_root(&slf4j)));
    // A Gradle build also finds jars installed in the Maven local repository (`mavenLocal()`).
    let groups = dependency_libraries(&[dep(true, "junit", "junit", "4.13")], Some(&m2), Some(&gradle));
    assert_eq!(groups[0].name, "Gradle: junit:junit:4.13");
}

#[test]
fn maven_snapshot_library_shows_the_resolved_jar() {
    use crate::libraries::{BuildDependency, dependency_libraries};
    let repo = tempfile::tempdir().unwrap();
    let dir = repo.path().join("com/example/sdk/1.0.1-SNAPSHOT");
    std::fs::create_dir_all(&dir).unwrap();
    let resolved = "sdk-1.0.1-20261210.093138-7.jar";
    let alias = dir.join("sdk-1.0.1-SNAPSHOT.jar");
    std::fs::write(&alias, b"current").unwrap();
    std::fs::write(dir.join("sdk-1.0.1-20261203.060507-3.jar"), b"old").unwrap();
    std::fs::write(dir.join(resolved), b"current").unwrap();
    // A newer download of the same size need not be the copy on the classpath.
    std::fs::write(dir.join("sdk-1.0.1-20261211.093138-8.jar"), b"another").unwrap();
    std::fs::write(dir.join("sdk-1.0.1-20261212.093138-9-sources.jar"), b"current").unwrap();
    let deps = [BuildDependency {
        gradle: false,
        group: "com.example".into(),
        artifact: "sdk".into(),
        version: "1.0.1-SNAPSHOT".into(),
    }];
    let groups = dependency_libraries(&deps, Some(repo.path()), None);
    assert_eq!(groups[0].name, "Maven: com.example:sdk:1.0.1-SNAPSHOT");
    assert_eq!(groups[0].roots[0].name, resolved);
    // JDT and source attachments still use the normalized path.
    assert_eq!(groups[0].roots[0].path, ide_core::IpcPath::from(ide_vfs::archive_root(&alias)));

    std::fs::write(&alias, b"local install").unwrap();
    let groups = dependency_libraries(&deps, Some(repo.path()), None);
    assert_eq!(groups[0].roots[0].name, "sdk-1.0.1-SNAPSHOT.jar");
}

#[test]
fn maven_snapshot_library_refreshes_without_a_pom_change() {
    use crate::libraries::{BuildDependency, dependency_groups};
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("m2");
    let dir = repo.join("g/a/1-SNAPSHOT");
    std::fs::create_dir_all(&dir).unwrap();
    let mut settings = Settings::default();
    settings.languages.java.maven.local_repository = repo.to_string_lossy().into_owned();
    let deps =
        [BuildDependency { gradle: false, group: "g".into(), artifact: "a".into(), version: "1-SNAPSHOT".into() }];
    let root = || dependency_groups(tmp.path(), &settings, &deps)[0].roots[0].clone();
    let first = "a-1-20261210.093138-9.jar";
    let second = "a-1-20261210.093138-10.jar";
    std::fs::write(dir.join(first), b"one").unwrap();
    std::fs::write(dir.join(second), b"second").unwrap();
    std::fs::write(dir.join("a-1-20261211.093138-11-tests.jar"), b"second").unwrap();
    assert_eq!(root().name, second);
    assert_eq!(root().path, ide_core::IpcPath::from(ide_vfs::archive_root(&dir.join(second))));
    let alias = dir.join("a-1-SNAPSHOT.jar");
    std::fs::write(&alias, b"one").unwrap();
    assert_eq!(root().name, first);
    std::fs::write(&alias, b"second").unwrap();
    assert_eq!(root().name, second);
}

#[test]
fn library_detection_is_cached_until_a_manifest_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let manifest = tmp.path().join("package.json");
    std::fs::write(&manifest, "{}").unwrap();
    let runs = std::cell::Cell::new(0);
    let detect = || {
        runs.set(runs.get() + 1);
        Vec::new()
    };
    let files = [manifest.clone()];
    crate::libraries::cached(tmp.path(), "test", "a".into(), &files, detect);
    crate::libraries::cached(tmp.path(), "test", "a".into(), &files, detect);
    assert_eq!(runs.get(), 1);
    std::fs::write(&manifest, r#"{"dependencies":{}}"#).unwrap();
    crate::libraries::cached(tmp.path(), "test", "a".into(), &files, detect);
    assert_eq!(runs.get(), 2);
    crate::libraries::cached(tmp.path(), "test", "b".into(), &files, detect);
    assert_eq!(runs.get(), 3);
}

#[test]
fn no_ecosystem_libraries_without_manifests() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(tmp.path().join("node_modules/react")).unwrap();
    assert!(crate::libraries::project_libraries(tmp.path(), &Settings::default(), &[]).is_empty());
}

/// Tools dir with vue-language-server and the given TypeScript files, plus a
/// project; returns (tools, project).
fn vue_setup(tmp: &Path, tools_ts: &str, project_ts: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let tools = tmp.join("tools/node_modules");
    let project = tmp.join("app");
    for (p, content) in [
        (tools.join(".bin/vue-language-server"), ""),
        (tools.join("@vue/language-server/package.json"), "{}"),
        (tools.join("typescript/lib").join(tools_ts), ""),
        (project.join("node_modules/typescript/lib").join(project_ts), ""),
        (project.join("node_modules/typescript/lib/tsserver.js"), ""),
    ] {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, content).unwrap();
    }
    (tools, project)
}

#[test]
fn vue_auto_keeps_vtsls_bundled_typescript_for_an_old_workspace_sdk() {
    let tmp = tempfile::tempdir().unwrap();
    let (tools, project) = vue_setup(tmp.path(), "typescript.js", "typescript.js");
    let bin = tools.join(".bin/vue-language-server");
    let lib = project.join("node_modules/typescript/lib");
    let manifest = lib.parent().unwrap().join("package.json");
    std::fs::write(&manifest, r#"{"version":"4.9.5"}"#).unwrap();
    let options = |root: &Path, version: &str, command: &Path| {
        let mut s = Settings::default();
        s.languages.typescript.version = version.into();
        s.tools.insert(
            "vue-language-server".into(),
            ide_core::settings::ToolSettings { path: command.to_string_lossy().into_owned() },
        );
        let mut cfg = server("vtsls");
        configure_server(&mut cfg, &project, root, &s);
        serde_json::to_value(cfg.initialization_options).unwrap()
    };
    let path = lib.to_string_lossy();
    assert_eq!(options(&project, "auto", &bin)["typescript"]["tsdk"], path.as_ref());
    std::fs::write(project.join("Panel.vue"), "").unwrap();
    assert_eq!(options(&project, "auto", &tools.join("missing"))["typescript"]["tsdk"], path.as_ref());
    for version in ["auto", ""] {
        let opts = options(&project, version, &bin);
        assert_eq!(opts["vtsls"]["tsserver"]["globalPlugins"][0]["name"], "@vue/typescript-plugin");
        assert!(opts.pointer("/typescript/tsdk").is_none());
        assert!(opts.pointer("/vtsls/autoUseWorkspaceTsdk").is_none());
    }
    for version in ["workspace", path.as_ref()] {
        assert_eq!(options(&project, version, &bin)["typescript"]["tsdk"], path.as_ref());
    }
    // A package's own SDK wins over the hoisted 4.9.5, even if its version is unknown.
    let app = project.join("packages/web");
    let local = app.join("node_modules/typescript/lib");
    std::fs::create_dir_all(&local).unwrap();
    std::fs::write(local.join("tsserver.js"), "").unwrap();
    std::fs::write(app.join("Panel.vue"), "").unwrap();
    for version in ["5.0.4", "6.0.3", "unknown"] {
        std::fs::write(local.parent().unwrap().join("package.json"), format!(r#"{{"version":"{version}"}}"#)).unwrap();
        let opts = options(&app, "auto", &bin);
        assert_eq!(opts["typescript"]["tsdk"], local.to_string_lossy().as_ref());
        assert_eq!(opts["vtsls"]["autoUseWorkspaceTsdk"], true);
    }
}

#[test]
fn vue_auto_needs_tsserver_protocol_in_typescript_js() {
    let tmp = tempfile::tempdir().unwrap();
    let (tools, project) = vue_setup(tmp.path(), "typescript.js", "typescript.js");
    let lib = project.join("node_modules/typescript/lib");
    let configured = |setting: &str| {
        let mut s = Settings::default();
        s.languages.typescript.version = setting.into();
        let mut cfg = server("vue-language-server");
        cfg.command = tools.join(".bin/vue-language-server").to_string_lossy().into_owned();
        configure_server(&mut cfg, &project, &project, &s);
        cfg
    };
    let selected = [format!("--tsdk={}", lib.to_string_lossy())];
    for version in ["5.3.3", "5.2.2", "4.9.5"] {
        std::fs::write(lib.parent().unwrap().join("package.json"), format!(r#"{{"version":"{version}"}}"#)).unwrap();
        assert_eq!(configured("workspace").args, selected);
        let auto = configured("auto");
        assert!(auto.launch_error.is_none());
        assert_eq!(auto.args.is_empty(), version != "5.3.3", "{version}");
    }
    // Falling back to the same old SDK through the server's own dependencies cannot work either.
    std::fs::write(tools.join("typescript/package.json"), r#"{"version":"4.9.5"}"#).unwrap();
    assert!(configured("auto").launch_error.is_some());
    assert_eq!(configured("workspace").args, selected);
}

#[test]
fn vue_language_server_gets_a_typescript_with_the_language_service_api() {
    // Issue #25: `typescript@latest` (7.x) in the tools dir has no `ts.server`.
    let mut bundled = Settings::default();
    bundled.languages.typescript.version = "bundled".into();
    let cases = [
        // (tools TypeScript, project TypeScript, expected --tsdk = project lib, launch error)
        ("typescript.js", "typescript.js", false, false), // own TypeScript 5/6 works
        ("tsc.js", "typescript.js", true, false),         // own TS 7: falls back to project's
        ("tsc.js", "tsc.js", false, true),                // nothing usable: clear error
    ];
    for (tools_ts, project_ts, uses_project, error) in cases {
        let tmp = tempfile::tempdir().unwrap();
        let (tools, project) = vue_setup(tmp.path(), tools_ts, project_ts);
        let mut cfg = server("vue-language-server");
        cfg.command = tools.join(".bin/vue-language-server").to_string_lossy().into_owned();
        configure_server(&mut cfg, &project, &project, &bundled);
        let tsdk = cfg.args.iter().find_map(|a| a.strip_prefix("--tsdk=")).map(std::path::PathBuf::from);
        let project_lib = project.join("node_modules/typescript/lib");
        assert_eq!(tsdk, uses_project.then_some(project_lib), "{tools_ts} / {project_ts}");
        assert_eq!(cfg.launch_error.is_some(), error, "{tools_ts} / {project_ts}");
    }

    // Default (`auto`) in a trusted project prefers the project's TypeScript; untrusted keeps own.
    let tmp = tempfile::tempdir().unwrap();
    let (tools, project) = vue_setup(tmp.path(), "typescript.js", "typescript.js");
    let lib = project.join("node_modules/typescript/lib");
    let mut cfg = server("vue-language-server");
    cfg.command = tools.join(".bin/vue-language-server").to_string_lossy().into_owned();
    configure_server(&mut cfg, &project, &project, &Settings::default());
    assert_eq!(cfg.args, [format!("--tsdk={}", lib.to_string_lossy())]);

    let mut untrusted = server("vue-language-server");
    untrusted.command = tools.join(".bin/vue-language-server").to_string_lossy().into_owned();
    crate::apply::configure_server_with_trust(
        &mut untrusted,
        &project,
        &project,
        &Settings::default(),
        crate::apply::WorkspaceTrust::Untrusted,
    );
    assert!(untrusted.args.is_empty());

    // Explicit `workspace` wins over the server's own too.
    let mut s = Settings::default();
    s.languages.typescript.version = "workspace".into();
    let mut cfg = server("vue-language-server");
    cfg.command = tools.join(".bin/vue-language-server").to_string_lossy().into_owned();
    configure_server(&mut cfg, &project, &project, &s);
    assert_eq!(cfg.args, [format!("--tsdk={}", lib.to_string_lossy())]);
}

#[test]
fn vue_server_beside_the_selected_node_uses_its_own_typescript() {
    let tmp = tempfile::tempdir().unwrap();
    let (tools, project) = vue_setup(tmp.path(), "typescript.js", "typescript.js");
    let bin = tools.join(".bin");
    npm_shim(&bin, "vue-language-server");
    let mut s = Settings::default();
    s.languages.node.interpreter = bin.join(exe("node")).to_string_lossy().into_owned();
    s.languages.typescript.version = "bundled".into();
    let mut cfg = server("vue-language-server");
    configure_server(&mut cfg, &project, &project, &s);
    assert_eq!(cfg.launch_error, None);
    assert!(cfg.args.is_empty(), "unexpected workspace fallback: {:?}", cfg.args);
}

/// An npm shim for `name` in `dir`: `name.cmd` on Windows, an executable elsewhere.
pub(crate) fn npm_shim(dir: &Path, name: &str) -> std::path::PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    let shim = dir.join(if cfg!(windows) { format!("{name}.cmd") } else { name.to_owned() });
    std::fs::write(&shim, "").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&shim, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    shim
}

#[test]
fn angular_language_server_probes_its_own_package_then_the_project() {
    let tmp = tempfile::tempdir().unwrap();
    let tools = tmp.path().join("tools/node_modules");
    let project = tmp.path().canonicalize().unwrap().join("app");
    let ngserver = npm_shim(&tools.join(".bin"), "ngserver");
    for (p, content) in [
        (tools.join("@angular/language-server/package.json"), "{}"),
        (project.join("node_modules/@angular/core/package.json"), r#"{"version":"17.3.0"}"#),
        (project.join("node_modules/typescript/lib/tsserver.js"), ""),
    ] {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, content).unwrap();
    }
    let configured = |command: &str, s: &Settings| {
        let mut cfg = server("angular-language-server");
        cfg.command = command.into();
        cfg.args = vec!["--stdio".into()];
        configure_server(&mut cfg, &project, &project, s);
        cfg
    };
    let probes = format!("{},{}", tools.join("@angular/language-server").to_string_lossy(), project.to_string_lossy());
    let project_lib = project.join("node_modules/typescript/lib").to_string_lossy().into_owned();
    // Default (`auto`) in a trusted project passes `--tsdk` for the project's TypeScript.
    let cfg = configured(&ngserver.to_string_lossy(), &Settings::default());
    assert_eq!(
        cfg.args,
        [
            "--stdio",
            "--ngProbeLocations",
            &probes,
            "--tsProbeLocations",
            &probes,
            "--tsdk",
            &project_lib,
            "--angularCoreVersion",
            "17.3.0",
            "--disableLetSyntax"
        ]
    );
    assert_eq!(cfg.launch_error, None);

    // Explicit `bundled` omits `--tsdk` and lets ngserver probe its own package first.
    let mut bundled = Settings::default();
    bundled.languages.typescript.version = "bundled".into();
    let cfg = configured(&ngserver.to_string_lossy(), &bundled);
    assert_eq!(
        cfg.args,
        [
            "--stdio",
            "--ngProbeLocations",
            &probes,
            "--tsProbeLocations",
            &probes,
            "--angularCoreVersion",
            "17.3.0",
            "--disableLetSyntax"
        ]
    );
    assert_eq!(cfg.launch_error, None);

    // Untrusted projects omit both `--tsdk` and the project directory from probe locations.
    let mut untrusted = server("angular-language-server");
    untrusted.command = ngserver.to_string_lossy().into_owned();
    untrusted.args = vec!["--stdio".into()];
    crate::apply::configure_server_with_trust(
        &mut untrusted,
        &project,
        &project,
        &Settings::default(),
        crate::apply::WorkspaceTrust::Untrusted,
    );
    let own_only = tools.join("@angular/language-server").to_string_lossy().into_owned();
    assert_eq!(
        untrusted.args,
        [
            "--stdio",
            "--ngProbeLocations",
            &own_only,
            "--tsProbeLocations",
            &own_only,
            "--angularCoreVersion",
            "17.3.0",
            "--disableLetSyntax"
        ]
    );

    // The project's TypeScript when selected explicitly too.
    let mut s = Settings::default();
    s.languages.typescript.version = "workspace".into();
    let args = configured(&ngserver.to_string_lossy(), &s).args;
    let tsdk = args.iter().position(|a| a == "--tsdk").map(|i| args[i + 1].clone());
    assert_eq!(tsdk, Some(project_lib));

    // Found on the selected Node.js's PATH like the launcher finds it, and
    // launched from there.
    let mut s = Settings::default();
    s.languages.node.interpreter = tools.join(".bin/node").to_string_lossy().into_owned();
    let cfg = configured("ngserver", &s);
    assert_eq!(ide_core::canonicalize(&cfg.command).unwrap(), ide_core::canonicalize(&ngserver).unwrap());
    assert!(cfg.args.contains(&probes));

    // Without its package the server can't start; not installed, it asks to be.
    let lone = npm_shim(&tmp.path().join("bin"), "ngserver");
    let cfg = configured(&lone.to_string_lossy(), &Settings::default());
    assert!(cfg.launch_error.is_some_and(|m| m.contains("@angular/language-server")));
    assert_eq!(cfg.args, ["--stdio"]);
    let cfg = configured(&tmp.path().join("nowhere/ngserver").to_string_lossy(), &Settings::default());
    assert_eq!((cfg.launch_error, cfg.args), (None, vec!["--stdio".to_owned()]));
}

#[test]
fn angular_language_server_is_found_behind_version_manager_shims() {
    let tmp = tempfile::tempdir().unwrap();
    let project = tmp.path().canonicalize().unwrap().join("app");
    std::fs::create_dir_all(&project).unwrap();
    let install = |node_modules: &Path| {
        let package = node_modules.join("@angular/language-server");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(package.join("package.json"), "{}").unwrap();
        package
    };
    let probes = |command: &Path, s: &Settings, env: &[(&str, &str)]| {
        let mut cfg = server("angular-language-server");
        cfg.command = command.to_string_lossy().into_owned();
        cfg.env.extend(env.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        configure_server(&mut cfg, &project, &project, s);
        cfg.args.iter().position(|a| a == "--ngProbeLocations").map(|i| cfg.args[i + 1].clone())
    };
    let with_project = |package: &Path| Some(format!("{},{}", package.to_string_lossy(), project.to_string_lossy()));

    // pnpm: the shim script runs the package from pnpm's global directory.
    let pnpm = tmp.path().join("pnpm");
    let package = install(&pnpm.join("global/v11/abc/node_modules"));
    let shim = npm_shim(&pnpm.join("bin"), "ngserver");
    let script = "exec node \"$basedir/../global/v11/abc/node_modules/@angular/language-server/bin/ngserver\" \"$@\"\n";
    std::fs::write(&shim, format!("#!/bin/sh\n{script}")).unwrap();
    assert_eq!(probes(&shim, &Settings::default(), &[]), with_project(&ide_core::canonicalize(&package).unwrap()));

    // Volta: the package's image, next to the shim's directory. Joined as the lookup
    // joins it: the probe locations compare as text, and Windows keeps a `/` as given.
    let volta = tmp.path().join("volta");
    let image = volta.join("tools").join("image").join("packages").join("@angular/language-server");
    let package = install(&image.join("lib").join("node_modules"));
    let shim = npm_shim(&volta.join("bin"), "ngserver");
    assert_eq!(probes(&shim, &Settings::default(), &[]), with_project(&package));

    // asdf, mise: the shim names only the command; the manager's npm shim knows
    // where global packages are, run as the server is: in the project (whose
    // `.tool-versions` picks the Node), with the login shell's and its own variables.
    let root_of = |package: &Path| package.parent().unwrap().parent().unwrap().display().to_string();
    let package = install(&tmp.path().join("asdf/installs/nodejs/24/lib/node_modules"));
    std::fs::write(project.join(".tool-versions"), "nodejs 24\n").unwrap();
    // The only writer in this test binary.
    ide_core::process::set_shell_env(vec![("OPENIDEA_TEST_SHELL".into(), "1".into())]);
    let shims = tmp.path().join(".asdf/shims");
    // The manager's npm runs on the first Node on PATH (`#!/usr/bin/env node`).
    std::fs::write(
        npm_shim(&shims, "npm"),
        if cfg!(windows) {
            "@if exist .tool-versions if \"%OPENIDEA_TEST_SHELL%\"==\"1\" call node\r\n"
        } else {
            "#!/bin/sh\n[ -f .tool-versions ] && [ \"$OPENIDEA_TEST_SHELL\" = 1 ] && exec node\n"
        },
    )
    .unwrap();
    std::fs::write(
        npm_shim(&shims, "node"),
        if cfg!(windows) {
            "@echo %OPENIDEA_TEST_NPM_ROOT%\r\n"
        } else {
            "#!/bin/sh\necho \"$OPENIDEA_TEST_NPM_ROOT\"\n"
        },
    )
    .unwrap();
    // Another installation's npm and Node, first on PATH.
    let node = tmp.path().join("node/bin");
    let other = root_of(&install(&tmp.path().join("node/lib/node_modules")));
    for name in ["npm", "node"] {
        std::fs::write(
            npm_shim(&node, name),
            if cfg!(windows) { format!("@echo {other}\r\n") } else { format!("#!/bin/sh\necho '{other}'\n") },
        )
        .unwrap();
    }
    let mut s = Settings::default();
    s.languages.node.interpreter = node.join("node").to_string_lossy().into_owned();
    let root = root_of(&package);
    let env = [("OPENIDEA_TEST_NPM_ROOT", root.as_str())];
    assert_eq!(probes(&npm_shim(&shims, "ngserver"), &s, &env), with_project(&package));
    // Not without the manager's own npm, nor for an executable elsewhere: the npm
    // on PATH may be another installation's.
    assert_eq!(probes(&npm_shim(&tmp.path().join("mise/shims"), "ngserver"), &s, &env), None);
    assert_eq!(probes(&npm_shim(&tmp.path().join("bin"), "ngserver"), &s, &env), None);
}

#[cfg(unix)]
#[test]
fn query_output_is_read_within_the_deadline() {
    // Keep process startup outside a tight timing budget even under workspace load.
    let timeout = std::time::Duration::from_secs(60);
    let env = [("PATH", "/usr/bin:/bin")];
    let started = std::time::Instant::now();
    let out = crate::exec::query_in(Path::new("/bin/sh"), &["-c", "printf /global/root"], None, &env, timeout);
    assert_eq!(out.as_deref(), Some("/global/root"));
    // EOF must return promptly, without waiting for the generous deadline.
    assert!(started.elapsed() < std::time::Duration::from_secs(30));
}

#[cfg(unix)]
#[test]
fn query_drains_both_pipes_before_the_child_exits() {
    let out = crate::exec::query_in(
        Path::new("/bin/sh"),
        &["-c", "head -c 262144 /dev/zero; head -c 262144 /dev/zero >&2"],
        None,
        &[("PATH", "/usr/bin:/bin")],
        std::time::Duration::from_secs(60),
    )
    .unwrap();
    assert_eq!(out.len(), 262144);
}

#[cfg(unix)]
#[test]
fn query_is_bounded_when_descendants_keep_pipes_open() {
    let tmp = tempfile::tempdir().unwrap();
    let pid = tmp.path().join("pid");
    // The descendant outlives the query; clean it up even if an assertion fails.
    struct Descendant(std::path::PathBuf);
    impl Drop for Descendant {
        fn drop(&mut self) {
            if let Ok(pid) = std::fs::read_to_string(&self.0) {
                let _ = std::process::Command::new("/bin/kill").arg(pid.trim()).status();
            }
        }
    }
    let _descendant = Descendant(pid.clone());
    let started = std::time::Instant::now();
    let out = crate::exec::query_in(
        Path::new("/bin/sh"),
        &["-c", "sleep 120 & echo $! > \"$1\"; printf /global/root", "wrapper", pid.to_str().unwrap()],
        None,
        &[("PATH", "/usr/bin:/bin")],
        std::time::Duration::from_secs(30),
    );
    assert_eq!(out.as_deref(), Some("/global/root"));
    // The descendant keeps both pipes open for longer than the query deadline.
    assert!(started.elapsed() < std::time::Duration::from_secs(90));
}

#[cfg(unix)]
#[test]
fn query_times_out_when_the_child_does_not_exit() {
    // exec avoids leaving a descendant behind when the timed-out child is killed.
    let out = crate::exec::query_in(
        Path::new("/bin/sh"),
        &["-c", "printf /global/root; exec sleep 120"],
        None,
        &[("PATH", "/usr/bin:/bin")],
        std::time::Duration::from_millis(100),
    );
    assert_eq!(out, None);
}

#[test]
fn max_java_picks_an_older_jdk() {
    let dir = tempfile::tempdir().unwrap();
    let jdk = |major: u32| {
        let home = dir.path().join(format!("jdk-{major}"));
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::write(home.join("release"), format!("JAVA_VERSION=\"{major}.0.1\"\n")).unwrap();
        std::fs::write(home.join("bin").join(exe("java")), "").unwrap();
        crate::java::jdk_at(&home).unwrap()
    };
    let (j17, j21, j25) = (jdk(17), jdk(21), jdk(25));
    let jdks = [j25.clone(), j21.clone(), j17];
    let mut cfg = LanguageServerConfig { max_java: Some(21), ..server("kotlin-language-server") };
    cfg.env.insert("JAVA_HOME".into(), j25.home.to_string_lossy().into_owned());
    crate::java::cap_java_home(&mut cfg, &jdks);
    assert_eq!(cfg.env["JAVA_HOME"], j21.home.to_string_lossy());

    // A JAVA_HOME that fits, or no limit: left alone.
    crate::java::cap_java_home(&mut cfg, &[]);
    assert_eq!(cfg.env["JAVA_HOME"], j21.home.to_string_lossy());
    let mut free = server("other");
    free.env.insert("JAVA_HOME".into(), j25.home.to_string_lossy().into_owned());
    crate::java::cap_java_home(&mut free, &jdks);
    assert_eq!(free.env["JAVA_HOME"], j25.home.to_string_lossy());
}

/// #3086: `gradle-wrapper.jar` excluded by a `*.jar` rule in `.gitignore`: `gradlew` can't
/// start, so the distribution the wrapper already unpacked runs instead.
#[test]
fn gradle_wrapper_without_its_jar_runs_the_unpacked_distribution() {
    use crate::apply::gradle_command;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let plain = if cfg!(windows) { "gradle.bat" } else { "gradle" };
    let wrapper = root.join(if cfg!(windows) { "gradlew.bat" } else { "gradlew" });
    std::fs::write(&wrapper, "").unwrap();
    std::fs::create_dir_all(root.join("gradle/wrapper")).unwrap();
    std::fs::write(
        root.join("gradle/wrapper/gradle-wrapper.properties"),
        "distributionUrl=https\\://services.gradle.org/distributions/gradle-4.10-bin.zip\n",
    )
    .unwrap();
    let mut settings = Settings::default();
    settings.languages.java.gradle.user_home = "user-home".into();
    let hash = root.join("user-home/wrapper/dists/gradle-4.10-bin/7ddd1b3f");
    let gradle = hash.join("gradle-4.10/bin").join(plain);
    std::fs::create_dir_all(gradle.parent().unwrap()).unwrap();
    std::fs::write(&gradle, "").unwrap();
    // Not marked complete: possibly half unpacked.
    assert_eq!(gradle_command(root, root, &settings), wrapper);
    std::fs::write(hash.join("gradle-4.10-bin.zip.ok"), "").unwrap();
    assert_eq!(gradle_command(root, root, &settings), gradle);
    // With its jar the wrapper runs as usual.
    std::fs::write(root.join("gradle/wrapper/gradle-wrapper.jar"), "").unwrap();
    assert_eq!(gradle_command(root, root, &settings), wrapper);
}

/// The same #3086 case for Gradle run configurations: detection names the build's own `gradlew`,
/// which can't start without its jar, so the launcher the settings choose runs the task instead.
#[test]
fn gradle_config_with_a_wrapper_without_its_jar_runs_the_unpacked_distribution() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let plain = if cfg!(windows) { "gradle.bat" } else { "gradle" };
    let wrapper = if cfg!(windows) { "gradlew.bat" } else { "./gradlew" };
    std::fs::write(root.join(if cfg!(windows) { "gradlew.bat" } else { "gradlew" }), "").unwrap();
    std::fs::create_dir_all(root.join("gradle/wrapper")).unwrap();
    std::fs::write(
        root.join("gradle/wrapper/gradle-wrapper.properties"),
        "distributionUrl=https\\://services.gradle.org/distributions/gradle-4.10-bin.zip\n",
    )
    .unwrap();
    let mut settings = Settings::default();
    settings.languages.java.gradle.user_home = "user-home".into();
    let hash = root.join("user-home/wrapper/dists/gradle-4.10-bin/7ddd1b3f");
    let dist = hash.join("gradle-4.10/bin").join(plain);
    std::fs::create_dir_all(dist.parent().unwrap()).unwrap();
    std::fs::write(&dist, "").unwrap();

    // Nothing unpacked to run instead: the wrapper stays so its failure names what is missing.
    let mut configs = [run("gradle", wrapper, &["test"])];
    apply_to_run_configs(&mut configs, root, &settings);
    assert_eq!(configs[0].command, wrapper);

    std::fs::write(hash.join("gradle-4.10-bin.zip.ok"), "").unwrap();
    let mut configs = [run("gradle", wrapper, &["test"])];
    apply_to_run_configs(&mut configs, root, &settings);
    assert_eq!(std::path::Path::new(&configs[0].command), dist);

    // With its jar the configuration keeps running the wrapper.
    std::fs::write(root.join("gradle/wrapper/gradle-wrapper.jar"), "").unwrap();
    let mut configs = [run("gradle", wrapper, &["test"])];
    apply_to_run_configs(&mut configs, root, &settings);
    assert_eq!(configs[0].command, wrapper);
}

#[test]
fn gradle_settings_precedence() {
    use crate::apply::{gradle_command, gradle_env};
    use ide_core::settings::GradleDistribution;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let plain = if cfg!(windows) { "gradle.bat" } else { "gradle" };
    let wrapper = root.join(if cfg!(windows) { "gradlew.bat" } else { "gradlew" });
    let mut settings = Settings::default();
    assert_eq!(gradle_command(root, root, &settings), std::path::PathBuf::from(plain));
    std::fs::write(&wrapper, "").unwrap();
    // The wrapper has its jar here: which launcher a wrapper-less one falls back to is
    // `gradle_config_with_a_wrapper_without_its_jar_runs_the_unpacked_distribution`'s subject.
    std::fs::create_dir_all(root.join("gradle/wrapper")).unwrap();
    std::fs::write(root.join("gradle/wrapper/gradle-wrapper.jar"), "").unwrap();
    assert_eq!(gradle_command(root, root, &settings), wrapper);
    let fallback = std::collections::BTreeMap::from([("JAVA_HOME".into(), "project-jdk".into())]);
    assert_eq!(gradle_env(root, &settings, fallback.clone()), fallback);
    settings.languages.java.gradle.jvm = "gradle-jdk".into();
    settings.languages.java.gradle.user_home = "gradle-cache".into();
    settings.languages.java.gradle.home = "local-gradle".into();
    let env = gradle_env(root, &settings, fallback);
    assert_eq!(env["JAVA_HOME"], root.join("gradle-jdk").to_string_lossy());
    assert_eq!(env["GRADLE_USER_HOME"], root.join("gradle-cache").to_string_lossy());
    // A stored local home is inactive in wrapper mode.
    assert_eq!(gradle_command(root, root, &settings), wrapper);
    for local in [false, true] {
        settings.languages.java.gradle.distribution =
            if local { GradleDistribution::Local } else { GradleDistribution::Wrapper };
        let expected = if local { root.join("local-gradle").join("bin").join(plain) } else { plain.into() };
        for explicit_java in [false, true] {
            for is_test in [false, true] {
                let mut configs =
                    [run("gradle", wrapper.to_str().unwrap(), &["test"]), run("gradle", plain, &["test"])];
                for c in &mut configs {
                    c.is_test = is_test;
                    if explicit_java {
                        c.env.insert("JAVA_HOME".into(), "explicit-jdk".into());
                    }
                }
                apply_to_run_configs(&mut configs, root, &settings);
                assert_eq!(configs[0].command, wrapper.to_string_lossy());
                assert_eq!(configs[1].command, expected.to_string_lossy());
                for c in &configs {
                    assert_eq!(
                        c.env["JAVA_HOME"],
                        if explicit_java {
                            "explicit-jdk".into()
                        } else {
                            root.join("gradle-jdk").to_string_lossy().into_owned()
                        }
                    );
                }
            }
        }
        assert_eq!(gradle_command(root, root, &settings), if local { expected } else { wrapper.clone() });
    }
}

/// The reporter of #440 has Node 26 in `~/.local/bin` and an 18 in `/usr/bin`; an SSH
/// exec channel's PATH puts `/usr/bin` first, so only the system's Node was listed.
#[test]
fn node_lists_every_install_on_the_search_path_not_only_the_first() {
    let tmp = tempfile::tempdir().unwrap();
    let (system, user) = (tmp.path().join("usr-bin"), tmp.path().join("local-bin"));
    for dir in [&system, &user] {
        std::fs::create_dir(dir).unwrap();
        std::fs::write(dir.join(exe("node")), "").unwrap();
    }
    let found = crate::exec::executables_in("node", [system.clone(), user.clone()].into_iter());
    assert_eq!(found, [system.join(exe("node")), user.join(exe("node"))]);
    // A directory without the executable contributes nothing.
    let found = crate::exec::executables_in("node", [tmp.path().join("empty"), user.clone()].into_iter());
    assert_eq!(found, [user.join(exe("node"))]);
}

#[test]
fn node_on_the_search_path_keeps_its_version_manager_as_source() {
    let home = Path::new("/home/me");
    let source = |p: &str| crate::discover::node_source(Path::new(p), Some(home));
    assert_eq!(source("/home/me/.nvm/versions/node/v24.0.0/bin/node"), "nvm");
    assert_eq!(source("/home/me/.volta/tools/image/node/24.0.0/bin/node"), "volta");
    assert_eq!(source("/home/me/.local/share/fnm/node-versions/v24/installation/bin/node"), "fnm");
    assert_eq!(source("/home/me/.local/bin/node"), "path");
    assert_eq!(source("/usr/bin/node"), "system");
}

#[test]
fn nvm_windows_discovers_inactive_versions_in_the_configured_root() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("nvm home");
    let root = tmp.path().join("Node Versions");
    let symlink_location = tmp.path().join("nodejs");
    for version in [home.join("v16.20.2"), root.join("v20.18.2"), root.join("v22.20.0"), root.join("not-a-version")] {
        std::fs::create_dir_all(&version).unwrap();
        std::fs::write(version.join("node.exe"), "").unwrap();
    }
    std::fs::create_dir(root.join("v24.1.0")).unwrap();
    std::fs::create_dir(&symlink_location).unwrap();
    let settings = format!("\u{feff}path: {}\r\nroot: {}\r\n", symlink_location.display(), root.display());
    std::fs::write(home.join("settings.txt"), &settings).unwrap();
    std::fs::write(symlink_location.join("settings.txt"), &settings).unwrap();
    let found = crate::discover::nvm_windows_nodes(Some(&home), Some(&symlink_location), None);
    assert_eq!(found, [home.join("v16.20.2/node.exe"), root.join("v20.18.2/node.exe"), root.join("v22.20.0/node.exe")]);
    let found = crate::discover::nvm_windows_nodes(None, Some(&symlink_location), None);
    assert_eq!(found, [root.join("v20.18.2/node.exe"), root.join("v22.20.0/node.exe")]);
}

#[cfg(unix)]
#[test]
fn nvm_windows_finds_other_versions_from_the_active_symlink() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("nvm");
    let link = tmp.path().join("nodejs");
    for version in ["v16.20.2", "v22.20.0"] {
        std::fs::create_dir_all(root.join(version)).unwrap();
        std::fs::write(root.join(version).join("node.exe"), "").unwrap();
    }
    std::os::unix::fs::symlink(root.join("v16.20.2"), &link).unwrap();
    assert_eq!(
        crate::discover::nvm_windows_nodes(None, Some(&link), None),
        [root.join("v16.20.2/node.exe"), root.join("v22.20.0/node.exe")]
    );
}

#[test]
fn php_sources_and_selected_interpreter() {
    let home = Path::new("/home/me");
    let source = |p: &str| crate::discover::php_source(Path::new(p), Some(home));
    assert_eq!(source("/home/me/.phpbrew/php/php-8.3.1/bin/php"), "phpbrew");
    assert_eq!(source("/home/me/.config/herd-lite/bin/php"), "herd");
    assert_eq!(source("/opt/homebrew/opt/php@8.2/bin/php"), "homebrew");
    assert_eq!(source("/home/me/bin/php"), "path");

    use crate::discover::{is_versioned_php_name, newest_first, versioned_php_in};
    let sdk = |path: &str, version: &str| crate::Sdk {
        path: std::path::PathBuf::from(path).into(),
        name: format!("PHP {version}"),
        version: Some(version.into()),
        source: "path".into(),
        home: None,
        extra: None,
    };
    let mut sdks = vec![
        sdk("/opt/homebrew/bin/php", "8.4.1"),
        sdk("/opt/homebrew/opt/php@8.1/bin/php", "8.1.31"),
        sdk("/opt/homebrew/opt/php@8.2/bin/php", "8.2.20"),
        sdk("/home/me/.phpbrew/php/php-8.3.9/bin/php", "8.3.9"),
        sdk("/home/me/.phpbrew/php/php-8.3.12/bin/php", "8.3.12"),
        sdk("/home/me/.phpbrew/php/php-7.4.33/bin/php", "7.4.33"),
        sdk("/usr/bin/php", "8.4.1"),
    ];
    newest_first(&mut sdks);
    let order: Vec<_> = sdks.iter().map(|s| s.version.clone().unwrap()).collect();
    assert_eq!(order, ["8.4.1", "8.4.1", "8.3.12", "8.3.9", "8.2.20", "8.1.31", "7.4.33"]);
    // Stable: on equal versions the PATH install stays first.
    assert_eq!(sdks[0].path.0, std::path::PathBuf::from("/opt/homebrew/bin/php"));
    for name in ["php8.1", "php81", "php8", "php8.3.exe"] {
        assert!(is_versioned_php_name(name), "{name}");
    }
    for name in ["php", "php-cgi8.1", "phpize8.1", "phpdbg8.1", "php-fpm8.1", "php8.", "php.8", "php8.1.2x", "phpunit"]
    {
        assert!(!is_versioned_php_name(name), "{name}");
    }

    if cfg!(windows) {
        return; // Unix paths
    }
    let bins = tempfile::tempdir().unwrap();
    for name in ["php", "php8.3", "php8.1", "php-cgi8.1", "phpize8.1", "phpdbg8.1"] {
        std::fs::write(bins.path().join(name), "").unwrap();
    }
    std::fs::create_dir(bins.path().join("php9.0")).unwrap();
    assert_eq!(
        versioned_php_in([bins.path().to_path_buf()]),
        vec![bins.path().join("php8.1"), bins.path().join("php8.3")]
    );

    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    assert_eq!(crate::apply::php_dir(tmp.path(), &s), None);
    s.languages.php.interpreter = "/opt/php82/bin/php".into();
    assert_eq!(crate::apply::php_dir(tmp.path(), &s), Some("/opt/php82/bin".into()));
    let mut configs = vec![
        run("php", "php", &["artisan", "serve"]),
        run("phpunit", "vendor/bin/phpunit", &[]),
        run("composer", "composer", &["run-script", "test"]),
        run("npm", "npm", &["run", "dev"]),
    ];
    apply_to_run_configs(&mut configs, tmp.path(), &s);
    assert_eq!(configs[0].command, "/opt/php82/bin/php");
    // Scripts with a `#!/usr/bin/env php` shebang find the selected PHP first on `PATH`.
    for c in &configs[..3] {
        assert!(c.env["PATH"].starts_with("/opt/php82/bin"), "{}: {:?}", c.kind, c.env.get("PATH"));
    }
    assert_eq!(configs[1].command, "vendor/bin/phpunit");
    assert!(configs[3].env.get("PATH").is_none_or(|p| !p.contains("php82")));
}

#[test]
fn intelephense_gets_the_php_language_level() {
    use serde_json::json;
    let tmp = tempfile::tempdir().unwrap();
    let configured = |name: &str, s: &Settings| {
        let mut cfg = server(name);
        configure_server(&mut cfg, tmp.path(), tmp.path(), s);
        cfg
    };
    let options = |cfg: LanguageServerConfig| serde_json::to_value(cfg.initialization_options).unwrap();

    // Nothing to resolve: the options stay as they were (the rest depends on the machine's tools).
    assert_eq!(configured("intelephense", &Settings::default()).initialization_options, None);

    std::fs::write(tmp.path().join("composer.json"), r#"{"require": {"php": "^7.4 || ^8.0"}}"#).unwrap();
    assert_eq!(
        options(configured("intelephense", &Settings::default())),
        json!({"environment": {"phpVersion": "7.4.0"}})
    );
    for other in ["phpactor", "basedpyright", "vtsls"] {
        assert_eq!(options(configured(other, &Settings::default())).get("environment"), None, "{other}");
    }

    let mut s = Settings::default();
    s.languages.php.language_level = "8.1".into();
    let mut cfg = server("intelephense");
    cfg.initialization_options = Some(toml::Value::try_from(json!({"clearCache": true})).unwrap());
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(options(cfg), json!({"clearCache": true, "environment": {"phpVersion": "8.1.0"}}));
}

#[test]
fn intelephense_gets_the_required_stubs_and_include_paths() {
    use serde_json::json;
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("composer.json"), r#"{"require": {"php": "^8.1", "ext-redis": "*"}}"#).unwrap();
    let mut s = Settings::default();
    s.languages.php.stubs = vec!["wordpress".into()];
    s.languages.php.include_paths = vec!["../platform".into()];
    let mut cfg = server("intelephense");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    let options = serde_json::to_value(cfg.initialization_options).unwrap();
    let stubs: Vec<&str> = options["stubs"].as_array().unwrap().iter().filter_map(|v| v.as_str()).collect();
    assert_eq!(stubs.len(), 70);
    assert_eq!((stubs[0], &stubs[68..]), ("apache", &["redis", "wordpress"][..]));
    assert_eq!(
        options["environment"],
        json!({"phpVersion": "8.1.0", "includePaths": [tmp.path().join("../platform").to_string_lossy()]})
    );

    let mut other = server("phpactor");
    configure_server(&mut other, tmp.path(), tmp.path(), &s);
    assert_eq!(other.initialization_options, None);
}

#[test]
fn phoxite_gets_the_php_settings_at_startup_and_on_every_configuration_change() {
    use serde_json::json;
    let tmp = tempfile::tempdir().unwrap();
    // Auto: Phoxite reads the version and the `ext-*` stubs from composer.json itself.
    std::fs::write(tmp.path().join("composer.json"), r#"{"require": {"php": "^8.1", "ext-redis": "*"}}"#).unwrap();
    let mut cfg = server("phoxite");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &Settings::default());
    assert_eq!((cfg.initialization_options, cfg.settings), (None, None));

    let mut s = Settings::default();
    s.languages.php.language_level = "8.3".into();
    s.languages.php.stubs = vec!["wordpress".into(), " ".into()];
    s.languages.php.include_paths = vec!["../platform".into()];
    s.languages.php.interpreter = "/opt/php83/bin/php".into();
    // As the settings resolve it (a drive is added on Windows).
    let interpreter = crate::apply::setting_path(tmp.path(), "/opt/php83/bin/php").unwrap();
    let own = json!({
        "phpVersion": "8.3",
        "includePaths": [tmp.path().join("../platform").to_string_lossy()],
        "stubs": ["wordpress"],
        "analyzers": {"phpPath": interpreter.to_string_lossy()},
    });
    let mut cfg = server("phoxite");
    cfg.initialization_options = Some(toml::Value::try_from(json!({"cacheDir": "/cache"})).unwrap());
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    assert_eq!(
        serde_json::to_value(&cfg.initialization_options).unwrap(),
        json!({"cacheDir": "/cache", "settings": own})
    );
    // What `workspace/didChangeConfiguration` carries: Phoxite reads the `phoxite` section.
    assert_eq!(cfg.settings, Some(json!({"phoxite": own})));

    // The server's own settings in Settings › Language Servers go on top, wrapped or not.
    for user in [
        json!({"frameworks": {"wordpress": "enabled"}, "phpVersion": "8.4"}),
        json!({"phoxite": {"frameworks": {"wordpress": "enabled"}, "phpVersion": "8.4"}}),
    ] {
        let mut s = s.clone();
        s.language_servers.entry("phoxite".into()).or_default().settings = Some(user);
        let mut cfg = server("phoxite");
        configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
        let sent = &cfg.settings.as_ref().unwrap()["phoxite"];
        assert_eq!(sent["frameworks"], json!({"wordpress": "enabled"}));
        assert_eq!((&sent["phpVersion"], &sent["stubs"]), (&json!("8.4"), &json!(["wordpress"])));
        assert_eq!(&serde_json::to_value(&cfg.initialization_options).unwrap()["settings"], sent);
    }

    let mut other = server("intelephense");
    configure_server(&mut other, tmp.path(), tmp.path(), &s);
    assert_eq!(other.settings, None);
}

#[test]
fn phpantom_is_trusted_and_gets_the_file_filters_at_startup_and_on_every_configuration_change() {
    use serde_json::json;
    let tmp = tempfile::tempdir().unwrap();
    let mut s = Settings::default();
    s.project_structure.excluded = vec!["storage/".into()];
    s.files.file_types.insert(
        "php".into(),
        ide_core::settings::FileTypeAssociation {
            // Only the patterns that name an extension: `inc`, `module`.
            patterns: vec![
                "*.inc".into(),
                " *.module ".into(),
                "*.blade.php".into(),
                "Jenkinsfile".into(),
                "*.".into(),
            ],
            ..Default::default()
        },
    );
    let mut cfg = server("phpantom");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
    let options = serde_json::to_value(&cfg.initialization_options).unwrap();
    assert_eq!(options["workspaceTrusted"], json!(true));
    let indexing = &options["indexing"];
    assert_eq!(indexing["extensions"], json!(["inc", "module"]));
    assert_eq!(indexing["exclude"], json!(s.exclude_globs()));
    assert!(s.exclude_globs().contains(&"/storage".to_owned()));
    // What `workspace/didChangeConfiguration` carries: PHPantom reads the `phpantom` section.
    assert_eq!(cfg.settings, Some(json!({"phpantom": {"indexing": indexing}})));

    // An empty list is sent too: it clears what an earlier notification set.
    let mut cfg = server("phpantom");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &Settings::default());
    assert_eq!(cfg.settings.unwrap()["phpantom"]["indexing"]["extensions"], json!([]));

    let mut other = server("phoxite");
    configure_server(&mut other, tmp.path(), tmp.path(), &s);
    assert_eq!(other.settings, None);
}

#[test]
fn go_constraints_change_only_protocol_settings() {
    use serde_json::json;
    let tmp = tempfile::tempdir().unwrap();
    let mut settings = Settings::default();
    let mut original = server("gopls");
    original.settings = Some(json!({"analyses":{"unusedparams":true}}));
    let mut defaults = original.clone();
    configure_server(&mut defaults, tmp.path(), tmp.path(), &settings);
    assert_eq!(
        defaults.settings,
        Some(json!({"analyses":{"unusedparams":true}, "buildFlags":[], "env":{}, "gofumpt":false}))
    );
    defaults.settings = original.settings.clone();
    assert_eq!(defaults, original);
    settings.languages.go.build_tags.custom = "integration".into();
    settings.languages.go.build_tags.os = "linux".into();
    let mut configured = original.clone();
    configure_server(&mut configured, tmp.path(), tmp.path(), &settings);
    assert_eq!(
        configured.settings.take(),
        Some(json!({
            "analyses":{"unusedparams":true}, "buildFlags":["-tags=integration"], "env":{"GOOS":"linux"},
            "gofumpt":false
        }))
    );
    configured.settings = original.settings.clone();
    assert_eq!(configured, original, "launch configuration stays unchanged for in-place reconfiguration");
    let mut other = server("rust-analyzer");
    configure_server(&mut other, tmp.path(), tmp.path(), &settings);
    assert_eq!(other.settings, None);
}

#[test]
fn go_empty_constraints_preserve_explicit_server_defaults() {
    use serde_json::json;
    let tmp = tempfile::tempdir().unwrap();
    let mut cfg = server("gopls");
    cfg.initialization_options = Some(
        toml::Value::try_from(json!({"buildFlags":["-tags=legacy"], "env":{"GOPROXY":"direct"}, "gofumpt":true}))
            .unwrap(),
    );
    configure_server(&mut cfg, tmp.path(), tmp.path(), &Settings::default());
    assert_eq!(cfg.settings, Some(json!({"buildFlags":["-tags=legacy"], "env":{"GOPROXY":"direct"}, "gofumpt":true})));
}

#[test]
fn go_gofumpt_setting_reaches_gopls_and_turns_off_in_place() {
    use crate::apply::server_protocol_overrides;
    use serde_json::json;
    let tmp = tempfile::tempdir().unwrap();
    let mut settings = Settings::default();
    settings.languages.go.gofumpt = true;
    let mut on = server("gopls");
    configure_server(&mut on, tmp.path(), tmp.path(), &settings);
    assert_eq!(on.settings.as_ref().unwrap()["gofumpt"], json!(true));
    assert_eq!(on.initialization_options, server("gopls").initialization_options);
    // The setting wins over the language definition's value.
    let mut explicit = server("gopls");
    explicit.settings = Some(json!({"gofumpt": false}));
    configure_server(&mut explicit, tmp.path(), tmp.path(), &settings);
    assert_eq!(explicit.settings.unwrap()["gofumpt"], json!(true));
    // Turned off: an explicit false, because gopls keeps omitted keys on reconfiguration.
    let mut off = server("gopls");
    configure_server(&mut off, tmp.path(), tmp.path(), &Settings::default());
    assert_eq!(off.settings.unwrap()["gofumpt"], json!(false));
    // Off leaves a server-level value alone.
    let mut own = server("gopls");
    own.settings = Some(json!({"gofumpt": true}));
    configure_server(&mut own, tmp.path(), tmp.path(), &Settings::default());
    assert_eq!(own.settings.unwrap()["gofumpt"], json!(true));
    // Off doesn't shadow gofumpt in Settings › Language Servers initializationOptions.
    let mut user = Settings::default();
    user.language_servers
        .insert("gopls".into(), serde_json::from_value(json!({"initializationOptions": {"gofumpt": true}})).unwrap());
    let mut from_user = server("gopls");
    configure_server(&mut from_user, tmp.path(), tmp.path(), &user);
    server_protocol_overrides(&mut from_user, &user);
    assert_eq!(from_user.settings.unwrap()["gofumpt"], json!(true));
    let mut other = server("rust-analyzer");
    configure_server(&mut other, tmp.path(), tmp.path(), &settings);
    assert_eq!(other.settings, None);
}

#[test]
fn go_modules_configure_gopls_in_place_and_commands_with_explicit_run_overrides() {
    use serde_json::json;
    let tmp = tempfile::tempdir().unwrap();
    let mut settings = Settings::default();
    settings.languages.go.modules.env = BTreeMap::from([
        ("GOPROXY".into(), "https://proxy.example".into()),
        ("GOPRIVATE".into(), "example.com/private".into()),
        ("GOFLAGS".into(), "-race".into()),
    ]);
    settings.languages.go.modules.auto_vendor = false;
    let mut cfg = server("gopls");
    configure_server(&mut cfg, tmp.path(), tmp.path(), &settings);
    let protocol = cfg.settings.take().unwrap();
    assert_eq!(protocol["env"]["GOFLAGS"], "-race -mod=mod");
    assert_eq!(protocol["env"]["GOPRIVATE"], "example.com/private");
    assert!(cfg.env.is_empty(), "module environment changes must not restart gopls");
    let mut run = run("go", "go", &["mod", "tidy"]);
    run.env.insert("GOPROXY".into(), "off".into());
    apply_to_run_configs(std::slice::from_mut(&mut run), tmp.path(), &settings);
    assert_eq!(run.env["GOPROXY"], "off");
    assert_eq!(run.env["GOPRIVATE"], "example.com/private");
    let mut cleared = server("gopls");
    configure_server(&mut cleared, tmp.path(), tmp.path(), &Settings::default());
    assert_eq!(cleared.settings.unwrap()["env"], json!({}));
}

#[test]
fn saving_a_loaded_run_configuration_drops_what_settings_derived() {
    if cfg!(windows) {
        return; // Unix paths
    }
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let touch = |rel: &str| {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, "").unwrap();
        p.to_string_lossy().into_owned()
    };
    let mut s = Settings::default();
    s.languages.python.interpreter = fake_venv(root, ".venv").to_string_lossy().into_owned();
    s.languages.node.interpreter = touch("node/bin/node");
    touch("rustup/toolchains/stable/bin/cargo");
    s.languages.rust.toolchain = root.join("rustup/toolchains/stable").to_string_lossy().into_owned();
    touch("go/bin/go");
    s.languages.go.goroot = root.join("go").to_string_lossy().into_owned();
    s.languages.go.gopath = root.join("gopath").to_string_lossy().into_owned();
    s.languages.go.modules.env = BTreeMap::from([("GOPROXY".into(), "https://proxy.example".into())]);
    fake_jdk(&root.join("jdk17"));
    s.languages.java.jdk = root.join("jdk17").to_string_lossy().into_owned();
    touch("maven/bin/mvn");
    s.languages.java.maven.home = root.join("maven").to_string_lossy().into_owned();
    s.languages.java.maven.user_settings = "/m2/settings.xml".into();
    s.languages.java.maven.local_repository = "/m2/repo".into();
    s.languages.ruby.interpreter = touch("ruby/bin/ruby");
    touch("ruby/bin/bundle");
    s.tools.insert("godot".into(), ide_core::settings::ToolSettings { path: touch("Godot/godot") });

    let saved = |kind: &str, command: &str, args: &[&str], env: &[(&str, &str)]| {
        let mut c = run(kind, command, args);
        c.detected = false;
        c.env = env.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
        c
    };
    // As the user saved them: bare tools, only their own environment.
    let configs = [
        saved("python", "python", &["app.py"], &[]),
        saved("pytest", ".venv/bin/pytest", &["-x"], &[("FOO", "1")]),
        saved("npm", "npm", &["run", "dev"], &[]),
        saved("cargo", "cargo", &["run"], &[]),
        saved("go", "go", &["run", "."], &[]),
        saved("go", "go", &["mod", "tidy"], &[("GOPROXY", "off")]),
        saved("maven", "mvn", &["package"], &[]),
        saved("tomcat", "catalina", &[], &[]),
        saved("ruby", "ruby", &["app.rb"], &[]),
        saved("rake", "bundle", &["exec", "rake"], &[("RAILS_ENV", "test")]),
        saved("godot", "godot", &["--path", "."], &[]),
        // The user's own values that merely look like derived ones stay.
        saved("cargo", "/opt/rust/bin/cargo", &["build"], &[("PATH", "/custom/bin")]),
        saved("maven", "mvn", &["verify"], &[("JAVA_HOME", "/other/jdk")]),
        saved("python", "python", &["x.py"], &[("VIRTUAL_ENV", "/elsewhere/venv")]),
    ];
    for user in configs {
        let mut loaded = user.clone();
        apply_to_run_configs(std::slice::from_mut(&mut loaded), root, &s);
        assert_ne!(loaded, user, "{} {}: settings apply to it", user.kind, user.command);
        let stored = without_derived(&loaded, root, &s);
        assert_eq!(stored, user, "{} {}: saved as the user left it", user.kind, user.command);
        let mut reloaded = stored;
        apply_to_run_configs(std::slice::from_mut(&mut reloaded), root, &s);
        assert_eq!(reloaded, loaded, "{} {}: runs the same after a save", user.kind, user.command);
    }

    // Another bare name for the interpreter comes back as the interpreter's own.
    let mut loaded = saved("python", "python3", &["app.py"], &[]);
    apply_to_run_configs(std::slice::from_mut(&mut loaded), root, &s);
    let mut normalized = without_derived(&loaded, root, &s);
    assert_eq!(normalized.command, exe("python"));
    apply_to_run_configs(std::slice::from_mut(&mut normalized), root, &s);
    assert_eq!(normalized, loaded, "normalizing the name must preserve the resolved configuration");

    // A saved configuration follows a later interpreter change instead of a frozen PATH.
    let mut loaded = saved("ruby", "ruby", &["app.rb"], &[]);
    apply_to_run_configs(std::slice::from_mut(&mut loaded), root, &s);
    let mut next = without_derived(&loaded, root, &s);
    s.languages.ruby.interpreter = touch("ruby2/bin/ruby");
    apply_to_run_configs(std::slice::from_mut(&mut next), root, &s);
    let ruby2 = root.join("ruby2/bin");
    assert_eq!(next.command, ruby2.join("ruby").to_string_lossy());
    assert!(next.env["PATH"].starts_with(&*ruby2.to_string_lossy()), "{}", next.env["PATH"]);

    // A Maven configuration (a detected one narrowed to a test, a tool window goal) follows a
    // later Maven home, settings file, local repository and JDK; options it sets itself stay.
    for detected in [true, false] {
        let mut goal = saved("maven", "mvn", &["test", "-Dtest=AppTest"], &[]);
        goal.detected = detected;
        let mut own = saved("maven", "mvn", &["-s", "/mine.xml", "test"], &[]);
        own.detected = detected;
        let mut loaded = [goal, own];
        apply_to_run_configs(&mut loaded, root, &s);
        let mut next = loaded.map(|c| without_derived(&c, root, &s));
        touch("maven2/bin/mvn");
        fake_jdk(&root.join("jdk21"));
        let mut s2 = s.clone();
        s2.languages.java.maven.home = root.join("maven2").to_string_lossy().into_owned();
        s2.languages.java.maven.user_settings = "/m3/settings.xml".into();
        s2.languages.java.maven.local_repository = "/m3/repo".into();
        s2.languages.java.jdk = root.join("jdk21").to_string_lossy().into_owned();
        apply_to_run_configs(&mut next, root, &s2);
        assert_eq!(next[0].command, root.join("maven2/bin/mvn").to_string_lossy());
        assert_eq!(next[0].args, ["-s", "/m3/settings.xml", "-Dmaven.repo.local=/m3/repo", "test", "-Dtest=AppTest"]);
        assert!(next[0].env["JAVA_HOME"].ends_with("jdk21"), "{}", next[0].env["JAVA_HOME"]);
        assert_eq!(next[1].args, ["-Dmaven.repo.local=/m3/repo", "-s", "/mine.xml", "test"]);
    }
}

#[test]
fn nested_python_configs_get_their_own_virtualenv_but_explicit_settings_stay_project_relative() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let outer = fake_venv(root, ".venv");
    let nested = fake_venv(&root.join("apps").join("python"), ".venv");
    let mut config = run("python", "python3", &["main.py"]);
    config.extras.module = Some("apps/python".into());
    apply_to_run_configs(std::slice::from_mut(&mut config), root, &Settings::default());
    assert_eq!(config.env["VIRTUAL_ENV"], nested.parent().unwrap().parent().unwrap().to_string_lossy());
    // A workspace member without its own virtualenv uses the one at the project root (uv workspaces).
    let mut member = run("pytest", "python3", &["-m", "pytest"]);
    member.extras.module = Some("packages/lib".into());
    apply_to_run_configs(std::slice::from_mut(&mut member), root, &Settings::default());
    assert_eq!(member.env["VIRTUAL_ENV"], outer.parent().unwrap().parent().unwrap().to_string_lossy());
    let mut settings = Settings::default();
    settings.languages.python.interpreter = root.join("custom/bin").join(exe("python")).to_string_lossy().into_owned();
    std::fs::create_dir_all(root.join("custom/bin")).unwrap();
    std::fs::write(root.join("custom/bin").join(exe("python")), "").unwrap();
    let mut config = run("python", "python3", &["main.py"]);
    config.extras.module = Some("apps/python".into());
    apply_to_run_configs(std::slice::from_mut(&mut config), root, &settings);
    assert_eq!(config.command, root.join("custom/bin").join(exe("python")).to_string_lossy());
}

#[test]
fn file_runtime_uses_nearest_virtualenv_and_explicit_project_settings_win() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let outer = fake_venv(root, ".venv");
    let inner = fake_venv(&root.join("apps/api"), ".venv");
    let near = root.join("apps/api/src/package");
    let settings = Settings::default();
    assert_eq!(crate::apply::python_interpreter_near(root, Some(&near), &settings), Some(inner));
    assert_eq!(crate::apply::python_interpreter_near(root, Some(&root.join("apps/other")), &settings), Some(outer));
    let mut settings = Settings::default();
    let selected = root.join("selected").join(exe("python"));
    std::fs::create_dir_all(root.join("selected")).unwrap();
    std::fs::write(&selected, "").unwrap();
    settings.languages.python.interpreter = selected.to_string_lossy().into_owned();
    assert_eq!(crate::apply::python_interpreter_near(root, Some(&near), &settings), Some(selected));
}

#[test]
fn an_interpreter_that_no_longer_exists_falls_back_to_the_project_virtualenv() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let venv = fake_venv(root, ".venv");
    let mut settings = Settings::default();
    settings.languages.python.interpreter = root.join("gone/python").to_string_lossy().into_owned();
    // Resolution skips the missing executable like PyCharm's "Invalid" SDKs.
    assert_eq!(crate::apply::python_interpreter(root, &settings), Some(venv.clone()));
    assert_eq!(crate::apply::python_interpreter_near(root, None, &settings), Some(venv.clone()));
    // Run configurations use the fallback instead of the dead path.
    let mut config = run("python", "python3", &["main.py"]);
    apply_to_run_configs(std::slice::from_mut(&mut config), root, &settings);
    assert_eq!(config.command, venv.to_string_lossy());
    assert_eq!(config.env["VIRTUAL_ENV"], venv.parent().unwrap().parent().unwrap().to_string_lossy());
    // A configured interpreter that still exists keeps winning over the venv.
    let real = root.join("real");
    std::fs::create_dir_all(&real).unwrap();
    let real_python = real.join(exe("python"));
    std::fs::write(&real_python, "").unwrap();
    settings.languages.python.interpreter = real_python.to_string_lossy().into_owned();
    assert_eq!(crate::apply::python_interpreter(root, &settings), Some(real_python));
}

#[test]
fn a_member_without_python_falls_back_to_the_primary_project_interpreter() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let primary = root.join("primary");
    let bare = root.join("bare");
    let outer = fake_venv(&primary, ".venv");
    // An attached member with a venv of its own uses it.
    let own = fake_venv(&root.join("own"), ".venv");
    let settings = Settings::default();
    assert_eq!(crate::apply::python_interpreter_near(&root.join("own"), Some(&own), &settings), Some(own));

    // A run configuration of the bare member runs on the primary project's venv.
    let mut config = run("python", "python3", &["main.py"]);
    config.extras.module = Some("src".into());
    apply_to_run_configs_in(std::slice::from_mut(&mut config), &bare, Some(&primary), &settings);
    assert_eq!(config.command, outer.to_string_lossy());
    assert_eq!(config.env["VIRTUAL_ENV"], outer.parent().unwrap().parent().unwrap().to_string_lossy());
    // Saving strips what settings derived, so the fallback keeps following settings.
    let stored = without_derived_in(&config, &bare, Some(&primary), &settings);
    assert_eq!(stored.command, "python", "the bare program, also on Windows");
    assert!(!stored.env.contains_key("VIRTUAL_ENV"));
    let mut reloaded = stored.clone();
    apply_to_run_configs_in(std::slice::from_mut(&mut reloaded), &bare, Some(&primary), &settings);
    assert_eq!(reloaded, config, "saving must preserve the complete resolved configuration");

    // A saved bare member must also follow a different primary project's auto-detected venv.
    let other_primary = root.join("other-primary");
    let other_python = fake_venv(&other_primary, ".venv");
    let mut moved = stored;
    apply_to_run_configs_in(std::slice::from_mut(&mut moved), &bare, Some(&other_primary), &settings);
    let mut expected = run("python", "python3", &["main.py"]);
    expected.extras.module = Some("src".into());
    apply_to_run_configs_in(std::slice::from_mut(&mut expected), &bare, Some(&other_primary), &settings);
    assert_eq!(moved.command, other_python.to_string_lossy());
    assert_eq!(moved, expected, "the saved configuration must not freeze the original venv or PATH");

    // The member's explicit interpreter wins over the primary project's venv —
    // when it exists (bare names stay bare; a missing path falls back).
    let mut chosen = Settings::default();
    chosen.languages.python.interpreter = root.join("bare/python").to_string_lossy().into_owned();
    std::fs::create_dir_all(&bare).unwrap();
    let bare_python = bare.join(exe("python"));
    std::fs::write(&bare_python, "").unwrap();
    chosen.languages.python.interpreter = bare_python.to_string_lossy().into_owned();
    let mut config = run("python", "python3", &["main.py"]);
    config.extras.module = Some("src".into());
    apply_to_run_configs_in(std::slice::from_mut(&mut config), &bare, Some(&primary), &chosen);
    assert_eq!(config.command, bare_python.to_string_lossy());
    assert!(!config.env.contains_key("VIRTUAL_ENV"));

    // An interpreter inherited from the primary follows a later change of its setting
    // (the paths are created here: resolution skips missing executables).
    let mut inherited = Settings::default();
    for dir in ["primary", "moved"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
        std::fs::write(root.join(dir).join(exe("python")), "").unwrap();
    }
    let primary_python = root.join("primary").join(exe("python"));
    let moved_python = root.join("moved").join(exe("python"));
    inherited.languages.python.interpreter = primary_python.to_string_lossy().into_owned();
    let mut config = run("python", "python3", &["main.py"]);
    config.extras.module = Some("src".into());
    apply_to_run_configs_in(std::slice::from_mut(&mut config), &bare, Some(&primary), &inherited);
    assert_eq!(config.command, primary_python.to_string_lossy());
    let stored = without_derived_in(&config, &bare, Some(&primary), &inherited);
    inherited.languages.python.interpreter = moved_python.to_string_lossy().into_owned();
    let mut reloaded = stored;
    apply_to_run_configs_in(std::slice::from_mut(&mut reloaded), &bare, Some(&primary), &inherited);
    assert_eq!(reloaded.command, moved_python.to_string_lossy());
}

#[test]
fn project_structure_module_jdk_language_level_and_external_libraries() {
    let temp = tempfile::tempdir().unwrap();
    let root_buf = ide_core::canonicalize(temp.path()).unwrap();
    let root = root_buf.as_path();
    let jdk17 = root.join("jdk17");
    let jdk21 = root.join("jdk21");
    fake_jdk(&jdk17);
    fake_jdk(&jdk21);

    let mut settings = Settings::default();
    settings.languages.java.jdk = jdk17.to_string_lossy().into_owned();
    settings.languages.java.language_level = "8".into();
    settings.project_structure.modules.insert(
        "service".into(),
        ide_core::settings::ModuleStructureSettings {
            jdk: jdk21.to_string_lossy().into_owned(),
            language_level: "21".into(),
            ..Default::default()
        },
    );

    assert_eq!(crate::apply::module_jdk(root, root, &settings).map(|j| j.home), Some(jdk17));
    assert_eq!(crate::apply::module_jdk(root, &root.join("service"), &settings).map(|j| j.home), Some(jdk21));
    assert_eq!(
        crate::apply::module_jdk(root, &root.join("nested/service"), &settings).map(|j| j.home),
        crate::apply::project_jdk(root, &settings).map(|j| j.home)
    );
    assert_eq!(crate::apply::effective_java_language_level(root, root, &settings), Some("8"));
    assert_eq!(crate::apply::effective_java_language_level(root, &root.join("service"), &settings), Some("21"));

    let mut cfg: ide_language::LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
    crate::apply::configure_java_compiler_with_level(&mut cfg, root, &settings.inspections, Some("8"));
    let prefs_files: Vec<_> = std::fs::read_dir(root.join("lsp/jdtls"))
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| std::fs::read_to_string(e.path()).unwrap())
        .collect();
    assert_eq!(prefs_files.len(), 1);
    assert!(prefs_files[0].contains("org.eclipse.jdt.core.compiler.source=1.8"));
    assert!(prefs_files[0].contains("org.eclipse.jdt.core.compiler.compliance=1.8"));
    assert!(prefs_files[0].contains("org.eclipse.jdt.core.compiler.codegen.targetPlatform=1.8"));

    let lib_dir = root.join("lib");
    std::fs::create_dir_all(&lib_dir).unwrap();
    let jar_file = lib_dir.join("servlet-api.jar");
    std::fs::write(&jar_file, b"").unwrap();
    settings.project_structure.libraries.push(ide_core::settings::ProjectLibrary {
        name: "servlet-api".into(),
        classes: vec!["lib/servlet-api.jar".into()],
        sources: vec![],
        javadocs: vec![],
        scope: ide_core::settings::DependencyScope::Provided,
    });
    let groups = crate::libraries::project_libraries(root, &settings, &[]);
    assert!(groups.iter().any(|g| g.name == "servlet-api" && g.kind == "library" && g.roots.len() == 1));

    let web_lib = root.join("WebRoot/WEB-INF/lib");
    std::fs::create_dir_all(&web_lib).unwrap();
    std::fs::write(web_lib.join("a.jar"), b"").unwrap();
    std::fs::write(web_lib.join("b.jar"), b"").unwrap();
    settings.project_structure.libraries.push(ide_core::settings::ProjectLibrary {
        name: "web-lib".into(),
        classes: vec!["WebRoot/WEB-INF/lib".into()],
        sources: vec![],
        javadocs: vec![],
        scope: ide_core::settings::DependencyScope::Runtime,
    });
    let groups = crate::libraries::project_libraries(root, &settings, &[]);
    let web = groups.iter().find(|g| g.name == "web-lib" && g.kind == "library").unwrap();
    let names: Vec<&str> = web.roots.iter().map(|r| r.name.as_str()).collect();
    assert_eq!(names, vec!["a.jar", "b.jar"]);
}

#[test]
fn plugin_interpreter_targets_route_all_php_node_command_families() {
    let mut settings = Settings::default();
    settings.languages.php.run_target = "plugin-target:php".into();
    settings.languages.node.run_target = "plugin-target:node".into();
    settings.languages.php.interpreter = "/local/php".into();
    settings.languages.node.interpreter = "/local/node".into();
    for (command, kind, expected) in [
        ("php", "php", "php"),
        ("composer", "composer", "php"),
        ("vendor/bin/phpunit", "phpunit", "php"),
        ("node", "node", "node"),
        ("npm", "npm", "node"),
        ("node_modules/.bin/vitest", "vitest", "node"),
        ("npx", "node", "node"),
    ] {
        let mut config: ide_run::RunConfig = serde_json::from_value(serde_json::json!({ "id":"run", "name":"run", "kind":kind, "command":command, "args":[], "env":{}, "detected":true, "isTest":false })).unwrap();
        crate::apply::apply_to_run_configs(std::slice::from_mut(&mut config), Path::new("/project"), &settings);
        assert_eq!(config.extras.target.as_deref(), Some(format!("plugin-target:{expected}").as_str()));
        assert_eq!(config.command, command);
        assert!(config.env.is_empty());
        assert!(crate::apply::without_derived(&config, Path::new("/project"), &settings).extras.target.is_none());
        config.extras.target = Some(String::new());
        crate::apply::apply_to_run_configs(std::slice::from_mut(&mut config), Path::new("/project"), &settings);
        assert_eq!(config.extras.target.as_deref(), Some(""));
    }
}

#[test]
fn tool_installs_resolve_project_relative_sdks_and_leave_path_fallback_unconfigured() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut s = Settings::default();
    let defaults = tool_install_environment(root, &s);
    assert!(!defaults.commands.contains_key("go"));
    assert!(!defaults.commands.contains_key("node"));
    assert!(!defaults.commands.contains_key("python"));
    assert!(!defaults.env.contains_key("GOROOT"));
    s.languages.go.goroot = "go-sdk".into();
    s.languages.node.interpreter = "node-sdk/bin/node".into();
    s.languages.ruby.interpreter = "ruby-sdk/bin/ruby".into();
    let runtime = tool_install_environment(root, &s);
    assert_eq!(runtime.commands["go"], root.join("go-sdk/bin").join(if cfg!(windows) { "go.exe" } else { "go" }));
    assert_eq!(runtime.env["GOROOT"], root.join("go-sdk").to_string_lossy());
    assert_eq!(runtime.commands["node"], root.join("node-sdk/bin/node"));
    assert_eq!(runtime.commands["ruby"], root.join("ruby-sdk/bin/ruby"));
    // A configured interpreter whose executable is missing is skipped here too:
    // the tool install environment only names Pythons that can actually run.
    std::fs::create_dir_all(root.join("python-sdk/bin")).unwrap();
    let real = root.join("python-sdk/bin").join(exe("python3.14"));
    std::fs::write(&real, "").unwrap();
    s.languages.python.interpreter = real.to_string_lossy().into_owned();
    assert_eq!(tool_install_environment(root, &s).commands["python"], real);
}

#[test]
fn vue_module_resolution_plugin_follows_the_vue_plugin() {
    let tmp = tempfile::tempdir().unwrap();
    let mut cfg = server("vtsls");
    crate::apply::merge_init_options(
        &mut cfg,
        serde_json::json!({ "vtsls": { "tsserver": { "globalPlugins": [crate::vue::tsserver_plugin(Path::new("/vue"))] } } }),
    );
    assert!(configure_vue_module_resolution(&mut cfg, tmp.path()));
    let plugins = cfg
        .initialization_options
        .as_ref()
        .map(|v| serde_json::to_value(v).unwrap())
        .unwrap()
        .pointer("/vtsls/tsserver/globalPlugins")
        .unwrap()
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(plugins.len(), 2);
    assert_eq!(plugins[0]["name"], "@vue/typescript-plugin");
    assert_eq!(plugins[1]["name"], "openidea-vue-module-resolution");
    let index = tmp.path().join("tsplugins/node_modules/openidea-vue-module-resolution/index.js");
    assert_eq!(std::fs::read_to_string(&index).unwrap(), include_str!("vue-module-resolution.js"));
    // Running again replaces its own entry instead of stacking copies.
    assert!(configure_vue_module_resolution(&mut cfg, tmp.path()));
    let plugins = cfg
        .initialization_options
        .as_ref()
        .map(|v| serde_json::to_value(v).unwrap())
        .unwrap()
        .pointer("/vtsls/tsserver/globalPlugins")
        .unwrap()
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(plugins.len(), 2);
}

#[test]
fn vtsls_gets_the_path_alias_plugin_for_vite_aliases() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, data) = (tmp.path().join("app"), tmp.path().join("data"));
    std::fs::create_dir_all(root.join("src")).unwrap();
    let mut cfg = server("vtsls");
    cfg.tsserver_project = true;
    assert!(!crate::apply::configure_path_aliases(&mut cfg, &root, &data), "no bundler configuration");
    std::fs::write(
        root.join("vite.config.js"),
        "import path from 'path';\nexport default { resolve: { alias: { '@': path.resolve(__dirname, 'src') } } };",
    )
    .unwrap();
    let mut other = server("typescript-language-server");
    other.tsserver_project = true;
    assert!(!crate::apply::configure_path_aliases(&mut other, &root, &data));
    // TypeScript 7's native server hosts no plugins.
    let mut native = server("vtsls");
    assert!(!crate::apply::configure_path_aliases(&mut native, &root, &data));
    crate::apply::merge_init_options(
        &mut cfg,
        serde_json::json!({ "vtsls": { "tsserver": { "globalPlugins": [crate::vue::tsserver_plugin(Path::new("/vue"))] } } }),
    );
    for _ in 0..2 {
        assert!(crate::apply::configure_path_aliases(&mut cfg, &root, &data));
        let init = serde_json::to_value(cfg.initialization_options.as_ref().unwrap()).unwrap();
        let names: Vec<_> = init
            .pointer("/vtsls/tsserver/globalPlugins")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["name"].clone())
            .collect();
        assert_eq!(names, ["@vue/typescript-plugin", "openidea-path-aliases"], "kept once, after the others");
    }
}

#[test]
fn without_the_vue_plugin_the_module_resolution_plugin_stays_out() {
    let tmp = tempfile::tempdir().unwrap();
    let mut cfg = server("vtsls");
    assert!(!configure_vue_module_resolution(&mut cfg, tmp.path()));
    assert!(cfg.initialization_options.is_none());
}

#[test]
fn server_command_paths_report_executables_set_for_built_in_servers() {
    let servers = [server("java-analyzer"), server("jdtls"), server("kmp-lsp")];
    let mut s = Settings::default();
    let entry = |command: &str| ide_core::settings::LanguageServerSettings {
        command: command.into(),
        languages: vec!["java".into()],
        ..Default::default()
    };
    s.language_servers.insert("java-analyzer".into(), entry("/opt/java-analyzer/bin/java-analyzer"));
    s.language_servers.insert("jdtls".into(), entry("bin/jdtls"));
    // A bare name is looked up like the definition's command.
    s.language_servers.insert("kmp-lsp".into(), entry("kmp-lsp-nightly"));
    let root = Path::new("/work");
    assert_eq!(
        server_command_paths(&servers, root, &s),
        [
            ("java-analyzer".to_owned(), "/opt/java-analyzer/bin/java-analyzer".into()),
            ("jdtls".to_owned(), root.join("bin/jdtls")),
        ]
    );
}

#[test]
fn server_command_paths_include_the_ruff_formatter_path() {
    let servers = [server("ruff")];
    let root = Path::new("/work");
    let mut s = Settings::default();
    assert!(server_command_paths(&servers, root, &s).is_empty());

    s.languages.ruff.path = "tools/ruff".into();
    assert_eq!(server_command_paths(&servers, root, &s), [("ruff".to_owned(), root.join("tools/ruff"))]);

    // Tools › Tools path wins over the formatter page.
    s.tools.insert("ruff".into(), ide_core::settings::ToolSettings { path: "/opt/ruff".into() });
    assert!(server_command_paths(&servers, root, &s).is_empty());
    s.tools.remove("ruff");

    // An explicit Language Servers command wins when it names a path.
    s.language_servers.insert(
        "ruff".into(),
        ide_core::settings::LanguageServerSettings { command: "/opt/ruff-server".into(), ..Default::default() },
    );
    assert_eq!(
        server_command_paths(&servers, root, &s),
        [("ruff".to_owned(), Path::new("/opt/ruff-server").to_path_buf())]
    );

    // A different command name is not replaced by the formatter path.
    s.language_servers.insert(
        "ruff".into(),
        ide_core::settings::LanguageServerSettings { command: "ruff-nightly".into(), ..Default::default() },
    );
    assert!(server_command_paths(&servers, root, &s).is_empty());

    // Blank formatter path contributes nothing.
    s.language_servers.clear();
    s.languages.ruff.path = " ".into();
    assert!(server_command_paths(&servers, root, &s).is_empty());
}

#[test]
fn unsatisfied_requirements_are_judged_without_pip_or_packaging() {
    let Some(base) = crate::exec::which("python3").or_else(|| crate::exec::which("python")) else { return };
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("env");
    // Like a uv environment: neither pip nor packaging.
    let status =
        std::process::Command::new(base).args(["-I", "-m", "venv", "--without-pip"]).arg(&home).status().unwrap();
    assert!(status.success());
    let python = home.join(bin_dir()).join(exe("python"));
    let site = std::process::Command::new(&python)
        .args(["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"])
        .output()
        .unwrap();
    let site = std::path::PathBuf::from(String::from_utf8(site.stdout).unwrap().trim());
    let info = site.join("Fake.Dist_Pkg-1.0.dist-info");
    std::fs::create_dir_all(&info).unwrap();
    std::fs::write(info.join("METADATA"), "Metadata-Version: 2.1\nName: Fake.Dist_Pkg\nVersion: 1.0\n").unwrap();
    let this_platform = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        std::env::consts::OS
    };
    // A broken install without a version neither fails the check nor counts as installed.
    let broken = site.join("Broken_Pkg-0.dist-info");
    std::fs::create_dir_all(&broken).unwrap();
    std::fs::write(broken.join("METADATA"), "Metadata-Version: 2.1\nName: Broken_Pkg\n").unwrap();
    let found = crate::python::unsatisfied_requirements(
        &python,
        &[
            "fake-dist-pkg",
            "FAKE_dist.pkg>=0.5",
            "fake-dist-pkg>=2",
            "openidea-not-installed-xyz[extra]==1",
            "openidea-not-installed-xyz; sys_platform == 'nowhere'",
            &format!("openidea-not-installed-xyz; sys_platform == '{this_platform}'"),
            "broken-pkg",
        ],
        &CancellationToken::new(),
    )
    .unwrap();
    let missing = || Some(crate::python::Unsatisfied { installed: None });
    let old = Some(crate::python::Unsatisfied { installed: Some("1.0".into()) });
    assert_eq!(found, [None, None, old, missing(), None, missing(), missing()]);
}

#[test]
fn requirements_are_judged_by_pep_440_and_pep_508() {
    let env: std::collections::HashMap<String, String> = [
        ("implementation_name", "cpython"),
        ("implementation_version", "3.12.1"),
        ("os_name", "posix"),
        ("platform_machine", "arm64"),
        ("platform_python_implementation", "CPython"),
        ("platform_release", "24.0.0"),
        ("platform_system", "Darwin"),
        ("platform_version", "Darwin Kernel"),
        ("python_full_version", "3.12.1"),
        ("python_version", "3.12"),
        ("sys_platform", "darwin"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v.to_owned()))
    .collect();
    let installed = [("django", "4.2"), ("numpy", "2.0.0rc1"), ("legacy", "not a version")]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    let found = crate::python::Environment { installed, env, site_dirs: Vec::new() };
    let old = |v: &str| Some(crate::python::Unsatisfied { installed: Some(v.into()) });
    let missing = Some(crate::python::Unsatisfied { installed: None });
    let cases: [(&str, Option<crate::python::Unsatisfied>); 13] = [
        ("Django>=5", old("4.2")),
        ("django~=4.1", None),
        ("Django==4.*", None),
        ("django!=4.2", old("4.2")),
        ("numpy>=2.0.0rc1", None),
        // An installed prerelease counts, as pip judges it; PEP 440 still keeps 2.0 prereleases out of <2.
        ("numpy>=1.0", None),
        ("numpy<2", old("2.0.0rc1")),
        ("missing-pkg; sys_platform == 'darwin'", missing),
        ("missing-pkg; python_version < '3.8'", None),
        ("missing-pkg; extra == 'docs'", None),
        ("legacy>=1", None),
        ("django @ https://example.com/django.zip", None),
        ("not a requirement !!", None),
    ];
    for (requirement, expected) in cases {
        assert_eq!(crate::python::judge(&found, &[requirement]), [expected], "{requirement}");
    }
}

#[test]
fn a_custom_package_index_is_found_in_pip_and_uv_configuration() {
    use crate::python::{pip_config_index, uv_config_index};
    assert_eq!(
        pip_config_index(
            "$ python -m pip config list\nglobal.timeout='60'\nglobal.index-url='https://pypi.acme.dev/simple'\n"
        )
        .as_deref(),
        Some("https://pypi.acme.dev/simple")
    );
    assert_eq!(
        pip_config_index(":env:.extra-index-url='https://a.example/simple https://b.example/simple'\n").as_deref(),
        Some("https://a.example/simple")
    );
    assert_eq!(
        pip_config_index(
            "global.index-url='https://pypi.org/simple'\ninstall.extra-index-url='https://pypi.python.org/simple https://a.example/simple'\n"
        )
        .as_deref(),
        Some("https://a.example/simple")
    );
    assert_eq!(
        pip_config_index("global.index-url='https://a.example/https://pypi.org/simple'\n").as_deref(),
        Some("https://a.example/https://pypi.org/simple")
    );
    assert_eq!(pip_config_index("global.timeout='60'\n"), None);
    assert_eq!(
        uv_config_index("uv.toml", "index-url = \"https://pypi.acme.dev/simple\"\n").as_deref(),
        Some("https://pypi.acme.dev/simple")
    );
    assert_eq!(
        uv_config_index(
            "pyproject.toml",
            "[project]\nname = \"x\"\n[[tool.uv.index]]\nname = \"acme\"\nurl = \"https://pypi.acme.dev/simple\"\n"
        )
        .as_deref(),
        Some("https://pypi.acme.dev/simple")
    );
    assert_eq!(uv_config_index("pyproject.toml", "[project]\nname = \"x\"\n"), None);
    assert_eq!(uv_config_index("uv.toml", "index-url = \"https://pypi.org/simple\"\n"), None);
    assert_eq!(
        uv_config_index(
            "uv.toml",
            "index-url = \"https://pypi.org/simple\"\n[[index]]\nurl = \"https://pypi.org/simple\"\n[[index]]\nurl = \"https://a.example/simple\"\n"
        )
        .as_deref(),
        Some("https://a.example/simple")
    );
}

#[test]
fn one_pip_run_at_a_time_per_environment() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("venv/bin")).unwrap();
    std::fs::write(dir.path().join("venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    let python = dir.path().join("venv/bin/python");
    let busy = crate::python::Busy::take(&python).unwrap();
    // `python3` of the same virtualenv is the same environment.
    assert!(crate::python::Busy::take(&dir.path().join("venv/bin/python3")).is_err());
    assert!(crate::python::Busy::take(&dir.path().join("other/python")).is_ok());
    drop(busy);
    assert!(crate::python::Busy::take(&python).is_ok());
}

#[test]
fn vtsls_gets_css_modules_kit_where_a_tsconfig_enables_it() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, tools) = (tmp.path().join("app"), tmp.path().join("tools"));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("tsconfig.json"), "{\n  // comments are fine\n  \"compilerOptions\": {}\n}").unwrap();
    let mut cfg = server("vtsls");
    cfg.tsserver_project = true;
    assert!(!crate::apply::configure_css_modules(&mut cfg, &root, Some(&tools)), "no cmkOptions");
    std::fs::write(root.join("tsconfig.json"), r#"{ "cmkOptions": { "enabled": true } }"#).unwrap();
    assert!(!crate::apply::configure_css_modules(&mut cfg, &root, None), "plugin not installed");
    let mut native = server("vtsls");
    assert!(!crate::apply::configure_css_modules(&mut native, &root, Some(&tools)), "TypeScript 7 hosts no plugins");
    for _ in 0..2 {
        assert!(crate::apply::configure_css_modules(&mut cfg, &root, Some(&tools)));
    }
    let init = serde_json::to_value(cfg.initialization_options.as_ref().unwrap()).unwrap();
    assert_eq!(
        init.pointer("/vtsls/tsserver/globalPlugins").unwrap(),
        &serde_json::json!([{
            "name": "@css-modules-kit/ts-plugin",
            "location": tools.to_string_lossy(),
            "languages": ["css"],
            "enableForWorkspaceTypeScriptVersions": true,
        }]),
        "once"
    );
}

#[test]
fn css_modules_kit_loads_before_the_vue_plugin_outside_a_vue_project() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, tools) = (tmp.path().join("app"), tmp.path().join("tools"));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("tsconfig.json"), r#"{ "cmkOptions": { "enabled": true } }"#).unwrap();
    let names = |root: &Path| {
        let mut cfg = server("vtsls");
        cfg.tsserver_project = true;
        let vue = serde_json::json!({ "vtsls": { "tsserver": { "globalPlugins": [
            { "name": "@vue/typescript-plugin" }, { "name": "openidea-vue-module-resolution" },
        ] } } });
        cfg.initialization_options = Some(toml::Value::try_from(vue).unwrap());
        assert!(crate::apply::configure_css_modules(&mut cfg, root, Some(&tools)));
        let init = serde_json::to_value(cfg.initialization_options.as_ref().unwrap()).unwrap();
        let plugins = init.pointer("/vtsls/tsserver/globalPlugins").unwrap().as_array().unwrap().clone();
        plugins.iter().map(|p| p["name"].as_str().unwrap().to_string()).collect::<Vec<_>>()
    };
    // Volar decorates a project once: the first Volar plugin to load is the one that works.
    assert_eq!(
        names(&root),
        ["@css-modules-kit/ts-plugin", "@vue/typescript-plugin", "openidea-vue-module-resolution"]
    );
    std::fs::write(root.join("package.json"), r#"{ "dependencies": { "vue": "^3.5.0" } }"#).unwrap();
    assert_eq!(
        names(&root),
        ["@vue/typescript-plugin", "openidea-vue-module-resolution", "@css-modules-kit/ts-plugin"]
    );
}

#[test]
fn css_files_reach_vtsls_only_once_css_modules_kit_is_installed() {
    let reg = ide_language::LanguageRegistry::load(None).unwrap();
    let css = reg.get(&ide_core::LanguageId::new("css")).unwrap().language_servers;
    let route = css.iter().find(|c| c.name == "vtsls").expect("css.toml routes CSS Modules to vtsls");
    assert!(route.require_root_marker);
    assert_eq!(route.root_markers, [crate::css_modules::MARKER]);
    // The rest of the definition is TypeScript's: whichever file starts the shared server, it runs the same.
    let ts = reg.get(&ide_core::LanguageId::new("typescript")).unwrap().language_servers;
    let ts = ts.iter().find(|c| c.name == "vtsls").unwrap();
    assert_eq!(
        (&route.command, &route.args, &route.initialization_options, route.tsserver_project),
        (&ts.command, &ts.args, &ts.initialization_options, ts.tsserver_project)
    );
    let mut servers = css.clone();
    crate::apply::drop_css_modules_route(&mut servers);
    assert_eq!(servers.len(), css.len() - 1);
    assert!(servers.iter().all(|c| c.name != "vtsls"));
}

#[test]
fn css_modules_kit_stays_the_ides_copy_when_the_project_declares_or_installs_it() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, tools, data) = (tmp.path().join("app"), tmp.path().join("tools"), tmp.path().join("data"));
    std::fs::create_dir_all(root.join("node_modules/@css-modules-kit/ts-plugin")).unwrap();
    std::fs::create_dir_all(root.join("node_modules/project-plugin")).unwrap();
    let tsconfig = |plugins: &str| {
        format!(r#"{{ "compilerOptions": {{ "plugins": [{plugins}] }}, "cmkOptions": {{ "enabled": true }} }}"#)
    };
    std::fs::write(root.join("tsconfig.json"), tsconfig(r#"{ "name": "@css-modules-kit/ts-plugin" }"#)).unwrap();
    let mut cfg = server("vtsls");
    cfg.tsserver_project = true;
    // In the host's order: the global plugins, then the tsconfig's.
    assert!(crate::apply::configure_css_modules(&mut cfg, &root, Some(&tools)));
    assert!(!crate::apply::configure_tsconfig_plugins(&mut cfg, &root, &data), "no probe location for it");
    let init = |cfg: &LanguageServerConfig| serde_json::to_value(cfg.initialization_options.as_ref().unwrap()).unwrap();
    let plugins = init(&cfg).pointer("/vtsls/tsserver/globalPlugins").unwrap().as_array().unwrap().clone();
    assert_eq!(plugins.len(), 1);
    assert_eq!(plugins[0]["location"], tools.to_string_lossy().as_ref());
    // Next to another declared plugin, the probe location holds that one only.
    std::fs::write(
        root.join("tsconfig.json"),
        tsconfig(r#"{ "name": "@css-modules-kit/ts-plugin" }, { "name": "project-plugin" }"#),
    )
    .unwrap();
    assert!(crate::apply::configure_tsconfig_plugins(&mut cfg, &root, &data));
    let paths = init(&cfg).pointer("/typescript/tsserver/pluginPaths").unwrap().as_array().unwrap().clone();
    let location = Path::new(paths[0].as_str().unwrap());
    assert!(location.join("node_modules/project-plugin").exists());
    assert!(!location.join("node_modules/@css-modules-kit").exists());
}

#[test]
fn vtsls_gets_the_styled_plugin_where_a_package_uses_styled_components_or_emotion() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, tools) = (tmp.path().join("app"), tmp.path().join("tools"));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("package.json"), r#"{ "dependencies": { "react": "^19.0.0" } }"#).unwrap();
    let mut cfg = server("vtsls");
    cfg.tsserver_project = true;
    assert!(!crate::apply::configure_styled(&mut cfg, &root, Some(&tools)), "no CSS-in-JS library");
    assert!(cfg.initialization_options.is_none());
    std::fs::write(root.join("package.json"), r#"{ "dependencies": { "@emotion/styled": "^11.14.0" } }"#).unwrap();
    assert!(!crate::apply::configure_styled(&mut cfg, &root, None), "plugin not installed");
    let mut native = server("vtsls");
    assert!(!crate::apply::configure_styled(&mut native, &root, Some(&tools)), "TypeScript 7 hosts no plugins");
    for _ in 0..2 {
        assert!(crate::apply::configure_styled(&mut cfg, &root, Some(&tools)));
    }
    let init = serde_json::to_value(cfg.initialization_options.as_ref().unwrap()).unwrap();
    assert_eq!(
        init.pointer("/vtsls/tsserver/globalPlugins").unwrap(),
        &serde_json::json!([{
            "name": "@styled/typescript-styled-plugin",
            "location": tools.to_string_lossy(),
            "enableForWorkspaceTypeScriptVersions": true,
        }]),
        "once"
    );
}

#[test]
fn the_styled_plugin_stays_one_ides_copy_when_the_tsconfig_declares_it() {
    let tmp = tempfile::tempdir().unwrap();
    let (root, tools, data) = (tmp.path().join("app"), tmp.path().join("tools"), tmp.path().join("data"));
    std::fs::create_dir_all(root.join("node_modules/@styled/typescript-styled-plugin")).unwrap();
    std::fs::write(root.join("package.json"), r#"{ "dependencies": { "styled-components": "^6.1.0" } }"#).unwrap();
    std::fs::write(
        root.join("tsconfig.json"),
        r#"{ "compilerOptions": { "plugins": [{ "name": "@styled/typescript-styled-plugin" }] } }"#,
    )
    .unwrap();
    let mut cfg = server("vtsls");
    cfg.tsserver_project = true;
    // In the host's order: the global plugins, then the tsconfig's.
    assert!(crate::apply::configure_styled(&mut cfg, &root, Some(&tools)));
    assert!(!crate::apply::configure_tsconfig_plugins(&mut cfg, &root, &data), "no probe location for it");
    let init = serde_json::to_value(cfg.initialization_options.as_ref().unwrap()).unwrap();
    let plugins = init.pointer("/vtsls/tsserver/globalPlugins").unwrap().as_array().unwrap();
    assert_eq!(plugins.len(), 1);
    assert_eq!(plugins[0]["location"], tools.to_string_lossy().as_ref());
    assert!(init.pointer("/typescript/tsserver/pluginPaths").is_none());
}

#[test]
fn vtsls_uses_the_selected_typescript_instead_of_its_bundled_one() {
    let tmp = tempfile::tempdir().unwrap();
    let lib = tmp.path().join("node_modules/typescript/lib");
    std::fs::create_dir_all(&lib).unwrap();
    std::fs::write(lib.join("tsserver.js"), "").unwrap();
    let options = |version: &str| {
        let mut s = Settings::default();
        s.languages.typescript.version = version.into();
        let mut cfg = server("vtsls");
        configure_server(&mut cfg, tmp.path(), tmp.path(), &s);
        serde_json::to_value(cfg.initialization_options).unwrap()
    };
    // vtsls only reads `typescript.tsdk` when `vtsls.autoUseWorkspaceTsdk` is on.
    for version in ["workspace", lib.to_string_lossy().as_ref()] {
        let opts = options(version);
        assert_eq!(opts["typescript"]["tsdk"], lib.to_string_lossy().as_ref(), "{version}");
        assert_eq!(opts["vtsls"]["autoUseWorkspaceTsdk"], true, "{version}");
    }
    assert!(options("bundled").pointer("/vtsls/autoUseWorkspaceTsdk").is_none());
}

#[test]
fn gleam_lsp_runs_on_the_pinned_gleam_of_a_trusted_project() {
    let tmp = tempfile::tempdir().unwrap();
    let gleam = tmp.path().join("gleam-1.10.0");
    std::fs::create_dir_all(&gleam).unwrap();
    std::fs::write(gleam.join(exe("gleam")), "").unwrap();
    let project = tmp.path().join("exercise");
    std::fs::create_dir_all(&project).unwrap();
    let pin = format!("[tools]\n\"aqua:gleam-lang/gleam\" = 'path:{}'\n", gleam.display());
    std::fs::write(project.join("mise.toml"), pin).unwrap();
    let first_on_path = |cfg: &LanguageServerConfig| cfg.env.get("PATH").and_then(|p| std::env::split_paths(p).next());

    let mut cfg = server("gleam");
    configure_server(&mut cfg, &project, &project, &Settings::default());
    assert_eq!(first_on_path(&cfg), Some(gleam.clone()));

    let mut untrusted = server("gleam");
    crate::apply::configure_server_with_trust(
        &mut untrusted,
        &project,
        &project,
        &Settings::default(),
        crate::apply::WorkspaceTrust::Untrusted,
    );
    assert_ne!(first_on_path(&untrusted), Some(gleam));
}

#[test]
#[cfg(unix)]
fn missing_imports_install_with_uv_add_in_a_uv_project_and_with_pip_elsewhere() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let script = |path: &Path, body: String| {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    let log = |p: &Path| std::fs::read_to_string(p).unwrap_or_default();
    let cancel = Default::default();
    let uv_log = tmp.path().join("uv.log");
    let uv = tmp.path().join("tools/uv");
    script(&uv, format!("#!/bin/sh\necho \"$PWD $@\" >> '{}'\n", uv_log.display()));

    // A uv project with its `.venv`; the file is in a subfolder.
    let project = tmp.path().canonicalize().unwrap().join("app");
    let pip_log = tmp.path().join("pip.log");
    let python = project.join(".venv/bin/python");
    script(&python, format!("#!/bin/sh\necho \"$@\" >> '{}'\n", pip_log.display()));
    std::fs::write(project.join(".venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    std::fs::write(project.join("pyproject.toml"), "[project]\nname = \"app\"\n").unwrap();
    std::fs::create_dir_all(project.join("pkg")).unwrap();
    let add = |python: &Path, package: &str, uv: Option<std::path::PathBuf>| {
        crate::python::add_package_with(python, package, &project.join("pkg"), &project, uv, &cancel, &|_| {})
    };
    // Without `uv.lock` or `[tool.uv]` it is not a uv project: uv only as pip's stand-in.
    assert_eq!(crate::python::uv_project(&python, &project.join("pkg"), &project), None);
    std::fs::write(project.join("uv.lock"), "").unwrap();
    assert_eq!(crate::python::uv_project(&python, &project.join("pkg"), &project), Some(project.clone()));
    add(&python, "requests", Some(uv.clone())).unwrap();
    assert_eq!(log(&uv_log).trim(), format!("{} add requests", project.display()));
    assert!(log(&pip_log).is_empty());

    // Not a package name: nothing runs.
    for bad in ["", "-r", "a b", "x;rm", "../x"] {
        assert!(add(&python, bad, Some(uv.clone())).is_err(), "{bad}");
    }

    // An interpreter outside the project's `.venv` is installed into with pip, not `uv add`.
    let other = tmp.path().join("other/bin/python");
    let other_log = tmp.path().join("other.log");
    script(&other, format!("#!/bin/sh\necho \"$@\" >> '{}'\n", other_log.display()));
    std::fs::write(tmp.path().join("other/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    assert_eq!(crate::python::uv_project(&other, &project.join("pkg"), &project), None);
    add(&other, "PyYAML", Some(uv.clone())).unwrap();
    assert!(log(&other_log).contains("-m pip install PyYAML"), "{}", log(&other_log));
    assert_eq!(log(&uv_log).lines().count(), 1);

    // `[tool.uv]` marks a uv project too; without uv installed it falls back to the installer.
    std::fs::remove_file(project.join("uv.lock")).unwrap();
    std::fs::write(project.join("pyproject.toml"), "[project]\nname = \"app\"\n\n[tool.uv]\ndev-dependencies = []\n")
        .unwrap();
    assert_eq!(crate::python::uv_project(&python, &project.join("pkg"), &project), Some(project.clone()));
    add(&python, "Pillow", None).unwrap();
    assert!(log(&pip_log).contains("-m pip install Pillow"), "{}", log(&pip_log));

    // A failing `uv add` is an error carrying its output.
    script(&uv, "#!/bin/sh\necho 'No solution found when resolving dependencies' >&2\nexit 1\n".to_owned());
    let err = add(&python, "nope-not-a-package", Some(uv)).unwrap_err();
    assert!(err.to_string().contains("No solution found"), "{err}");
}

#[test]
fn gleam_runs_use_the_pinned_gleam_erlang_and_rebar3() {
    let tmp = tempfile::tempdir().unwrap();
    let file = |path: std::path::PathBuf| {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    };
    let tools = tmp.path().join("tools");
    let (gleam, erlang, erlang_26, rebar3) =
        (tools.join("gleam"), tools.join("erlang-27"), tools.join("erlang-26"), tools.join("rebar3"));
    file(gleam.join(exe("gleam")));
    file(erlang.join("bin").join(exe("erl")));
    file(erlang_26.join("bin").join(exe("erl")));
    file(rebar3.join("rebar3"));
    let workspace = tmp.path().join("exercism");
    let pins = format!(
        "[tools]\n\"aqua:gleam-lang/gleam\" = 'path:{}'\nerlang = 'path:{}'\n\"github:erlang/rebar3\" = 'path:{}'\n",
        gleam.display(),
        erlang.display(),
        rebar3.display()
    );
    std::fs::create_dir_all(workspace.join("lasagna")).unwrap();
    std::fs::create_dir_all(workspace.join("accumulate")).unwrap();
    std::fs::write(workspace.join("mise.toml"), pins).unwrap();
    std::fs::write(
        workspace.join("accumulate/mise.toml"),
        format!("[tools]\nerlang = 'path:{}'\n", erlang_26.display()),
    )
    .unwrap();
    let nested = |name: &str| {
        let mut c = run("gleam", "gleam", &["test"]);
        c.cwd = Some(Path::new(name).into());
        c.extras.module = Some(name.into());
        c
    };
    let mut own = run("gleam", "gleam", &["run"]);
    own.env.insert("PATH".into(), "/usr/bin".into());
    let s = Settings::default();
    let mut configs = vec![
        nested("lasagna"),
        nested("accumulate"),
        own,
        run("rebar3", "rebar3", &["eunit"]),
        run("mix", "mix", &["test"]),
    ];
    apply_to_run_configs(&mut configs, &workspace, &s);
    let leading =
        |c: &RunConfig| -> Vec<std::path::PathBuf> { std::env::split_paths(&c.env["PATH"]).take(3).collect() };
    assert_eq!(leading(&configs[0]), [gleam.clone(), erlang.join("bin"), rebar3.clone()]);
    assert_eq!(configs[0].command, "gleam");
    assert_eq!(leading(&configs[1]), [gleam, erlang_26.join("bin"), rebar3], "the exercise's own pin wins");
    assert_eq!(configs[2].env["PATH"], "/usr/bin", "the configuration's own PATH");
    assert!(!configs[3].env.contains_key("PATH") && !configs[4].env.contains_key("PATH"));

    let saved = without_derived(&configs[0], &workspace, &s);
    assert!(!saved.env.contains_key("PATH"));
    let mut reloaded = [saved];
    apply_to_run_configs(&mut reloaded, &workspace, &s);
    assert_eq!(reloaded[0].env["PATH"], configs[0].env["PATH"]);
}
