//! Gleam runs on the Gleam, Erlang and rebar3 versions pinned for mise, the project's pins
//! first and the global config's after them. One test in its own binary: it points
//! `MISE_DATA_DIR` and `MISE_GLOBAL_CONFIG_FILE` at a fake layout.
#![cfg(unix)]

use ide_core::settings::Settings;
use ide_run::RunConfig;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn gleam_test(cwd: &str) -> RunConfig {
    RunConfig {
        id: format!("gleam:test:{cwd}"),
        name: format!("{cwd}: gleam test"),
        kind: "gleam".into(),
        command: "gleam".into(),
        args: vec!["test".into()],
        cwd: Some(Path::new(cwd).into()),
        env: BTreeMap::new(),
        detected: true,
        is_test: true,
        debug_adapter: None,
        allow_parallel: false,
        extras: ide_run::RunExtras { module: Some(cwd.into()), ..Default::default() },
    }
}

/// The run's `PATH` entries that lie in the fake installs.
fn pinned_dirs(root: &Path, config: &RunConfig, installs: &Path) -> Vec<PathBuf> {
    let mut configs = [config.clone()];
    ide_sdk::apply::apply_to_run_configs(&mut configs, root, &Settings::default());
    let Some(path) = configs[0].env.get("PATH") else { return Vec::new() };
    std::env::split_paths(path).filter(|d| d.starts_with(installs)).collect()
}

#[test]
fn gleam_runs_take_each_tool_from_the_closest_pin() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = ide_core::canonicalize(tmp.path()).unwrap();
    let mise = tmp.join("mise");
    let global = tmp.join("global.toml");
    // SAFETY: the only test in this binary.
    unsafe {
        std::env::set_var("HOME", tmp.join("home"));
        std::env::set_var("MISE_DATA_DIR", &mise);
        std::env::set_var("ASDF_DATA_DIR", tmp.join("asdf"));
        std::env::set_var("MISE_GLOBAL_CONFIG_FILE", &global);
    }
    let installs = mise.join("installs");
    for v in ["1.10.0", "1.19.2"] {
        write(&installs.join("aqua-gleam-lang-gleam").join(v).join("gleam"), "");
    }
    for v in ["27.3.2", "29.2"] {
        write(&installs.join("erlang").join(v).join("bin/erl"), "");
    }
    for v in ["3.24.0", "3.28.1"] {
        write(&installs.join("github-erlang-rebar3").join(v).join("rebar3"), "");
    }
    let latest =
        "[tools]\n\"aqua:gleam-lang/gleam\" = 'latest'\nerlang = 'latest'\n\"github:erlang/rebar3\" = 'latest'\n";
    write(&global, latest);

    // An Exercism workspace: one `mise.toml` above every exercise pins all three tools.
    let workspace = tmp.join("exercism");
    write(&workspace.join("lasagna/gleam.toml"), "name = \"lasagna\"\n");
    write(
        &workspace.join("mise.toml"),
        "[tools]\n\"aqua:gleam-lang/gleam\" = \"1.10.0\"\nerlang = \"27.3.2\"\n\"github:erlang/rebar3\" = \"3.24.0\"\n",
    );
    assert_eq!(
        pinned_dirs(&workspace, &gleam_test("lasagna"), &installs),
        [
            installs.join("aqua-gleam-lang-gleam/1.10.0"),
            installs.join("erlang/27.3.2/bin"),
            installs.join("github-erlang-rebar3/3.24.0"),
        ]
    );

    // Only Gleam pinned: Erlang and rebar3 come from the global config, as in a `mise activate` shell.
    let app = tmp.join("app");
    write(&app.join("mise.toml"), "[tools]\n\"aqua:gleam-lang/gleam\" = \"1.10.0\"\n");
    assert_eq!(
        pinned_dirs(&app, &gleam_test(""), &installs),
        [
            installs.join("aqua-gleam-lang-gleam/1.10.0"),
            installs.join("erlang/29.2/bin"),
            installs.join("github-erlang-rebar3/3.28.1"),
        ]
    );

    // A pinned Gleam that is not installed leaves `gleam` to the PATH; with nothing else
    // pinned, the run gets no PATH of its own.
    write(&global, "");
    let missing = tmp.join("missing");
    write(&missing.join("mise.toml"), "[tools]\ngleam = \"1.11\"\n");
    let mut configs = [gleam_test("")];
    ide_sdk::apply::apply_to_run_configs(&mut configs, &missing, &Settings::default());
    assert!(!configs[0].env.contains_key("PATH"), "{:?}", configs[0].env);
}
