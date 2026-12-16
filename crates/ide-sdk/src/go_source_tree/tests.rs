use super::*;
use crate::apply::{configure_server, server_protocol_overrides};
use ide_core::settings::LanguageServerSettings;
use std::fs;

const TOOLS: [&str; 4] = ["compile", "asm", "cgo", "link"];

fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn executable(path: &Path, text: &str) {
    write(path, text);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
}

fn tree_with(dir: &Path, std_go: &str, cmd_go: &str) {
    write(&dir.join("src/go.mod"), &format!("module std\n\n{std_go}\n"));
    write(&dir.join("src/cmd/go.mod"), &format!("module cmd\n\n{cmd_go}\n"));
    write(&dir.join("src/internal/goversion/goversion.go"), "package goversion\n");
}

fn tools(install: &Path, names: &[&str]) {
    for name in names {
        executable(&install.join("pkg/tool/x").join(crate::exe(name)), "");
    }
}

fn sdk(dir: &Path, version: &str) -> PathBuf {
    write(&dir.join("VERSION"), &format!("go{version}\ntime 2026-01-01T00:00:00Z\n"));
    executable(&dir.join("bin").join(crate::exe("go")), "");
    tools(dir, &TOOLS);
    dir.to_path_buf()
}

/// A source tree that wants Go 1.26 and SDKs 1.26.8 / 1.25.8 beside it.
struct Fixture {
    _tmp: tempfile::TempDir,
    base: PathBuf,
    tree: PathBuf,
    sdk: PathBuf,
    old: PathBuf,
    helper: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let tree = base.join("tree");
        tree_with(&tree, "go 1.26", "go 1.26");
        let new = sdk(&base.join("sdk"), "1.26.8");
        let old = sdk(&base.join("old"), "1.25.8");
        Self { tree, sdk: new, old, helper: base.join("Open IDEA/openidea"), base, _tmp: tmp }
    }

    fn settings(&self) -> Settings {
        let mut settings = Settings::default();
        settings.languages.go.goroot = self.sdk.to_string_lossy().into_owned();
        settings
    }

    /// The hook's steps before [`configure_gopls`].
    fn prepared(&self, settings: &Settings) -> LanguageServerConfig {
        let mut cfg = gopls();
        configure_server(&mut cfg, &self.tree, &self.tree.join("src"), settings);
        server_protocol_overrides(&mut cfg, settings);
        cfg
    }

    fn configure(&self, settings: &Settings) -> (LanguageServerConfig, LanguageServerConfig, Status) {
        let before = self.prepared(settings);
        let mut cfg = before.clone();
        let outcome =
            configure_gopls(&mut cfg, &self.tree, &self.tree.join("src"), settings, Some(&self.helper)).unwrap();
        assert_eq!(outcome.tree, self.tree);
        (before, cfg, outcome.status)
    }

    fn flag(&self, sdk: &Path) -> String {
        toolexec_flag(&self.helper, &self.tree.join("pkg").join("tool"), &sdk.join("pkg").join("tool")).unwrap()
    }
}

fn gopls() -> LanguageServerConfig {
    serde_json::from_value(json!({ "name": "gopls", "command": "gopls", "root-markers": ["go.work", "go.mod"] }))
        .unwrap()
}

fn server_settings(value: Value) -> LanguageServerSettings {
    serde_json::from_value(value).unwrap()
}

fn with_server(mut settings: Settings, value: Value) -> Settings {
    settings.language_servers.insert("gopls".into(), server_settings(value));
    settings
}

fn all_settings(cfg: &LanguageServerConfig) -> Value {
    let mut all = serde_json::to_value(&cfg.initialization_options).unwrap();
    merge(&mut all, cfg.settings.clone().unwrap_or(Value::Null));
    all
}

fn joined(dirs: &[PathBuf]) -> String {
    std::env::join_paths(dirs).unwrap().to_string_lossy().into_owned()
}

#[test]
fn finds_the_tree_from_the_roots_the_ide_picks() {
    let f = Fixture::new();
    for server_root in ["", "src", "src/cmd", "misc"] {
        assert_eq!(find(&f.tree, &f.tree.join(server_root)), Some(f.tree.clone()), "{server_root}");
    }
    assert_eq!(find(&f.base, &f.tree.join("src")), Some(f.tree.clone()));
    assert_eq!(find(&f.tree.join("src"), &f.tree.join("src")), None, "above the project");
}

#[test]
fn needs_all_three_marks_of_the_tree() {
    for missing in ["src/go.mod", "src/cmd/go.mod", "src/internal/goversion/goversion.go"] {
        let f = Fixture::new();
        fs::remove_file(f.tree.join(missing)).unwrap();
        assert_eq!(find(&f.tree, &f.tree.join("src")), None, "{missing}");
    }
    for (file, text) in [("src/go.mod", "module stdlib\n"), ("src/cmd/go.mod", "module cmdtools\n")] {
        let f = Fixture::new();
        write(&f.tree.join(file), text);
        assert_eq!(find(&f.tree, &f.tree.join("src")), None, "{text}");
    }
    let f = Fixture::new();
    write(&f.tree.join("go.mod"), "module std\n");
    fs::remove_file(f.tree.join("src/go.mod")).unwrap();
    assert_eq!(find(&f.tree, &f.tree.join("src")), None, "module std elsewhere");
    let plain = f.base.join("app");
    write(&plain.join("src/cmd/go.mod"), "module cmd\n");
    assert_eq!(find(&plain, &plain.join("src/cmd")), None);
}

#[test]
fn reads_quoted_and_commented_module_directives() {
    let f = Fixture::new();
    write(&f.tree.join("src/go.mod"), "// Deprecated: no.\n\nmodule \"std\" // comment\n\ngo 1.26\n");
    assert_eq!(find(&f.tree, &f.tree.join("src")), Some(f.tree.clone()));
}

#[test]
fn orders_versions_as_go_does() {
    let v = |s| Version::parse(s).unwrap();
    assert!(v("1.27") < v("1.27rc1"));
    assert!(v("1.27rc1") < v("go1.27.0"));
    assert!(v("1.27beta1") < v("1.27rc1"));
    assert!(v("1.26") < v("go1.26.0"));
    assert!(v("go1.26.8") < v("1.27"));
    assert!(v("go1.27rc1") > v("1.27"));
    assert_eq!(v("1.20"), v("1.20.0"));
    assert_eq!(v("go1.22.2-X:nocoverageredesign"), v("1.22.2"));
    for bad in ["devel go1.27-abc", "", "1", "go", "1.x"] {
        assert_eq!(Version::parse(bad), None, "{bad}");
    }
}

#[test]
fn compares_the_sdk_with_the_newest_go_line() {
    let cases = [
        ("1.25.8", "go 1.26", "go 1.26", false),
        ("1.26.7", "go 1.26", "go 1.26.0", true),
        ("1.27.3", "go 1.26", "go 1.26", true),
        ("1.26.8", "go 1.26", "go 1.27", false),
        ("1.26.8", "", "go 1.27", false),
        ("1.26.8", "go what", "go 1.27", false),
        ("1.26.8", "go 1.27", "", false),
        ("1.20.1", "", "go what", true),
    ];
    for (version, std_go, cmd_go, fits) in cases {
        let f = Fixture::new();
        tree_with(&f.tree, std_go, cmd_go);
        write(&f.sdk.join("VERSION"), &format!("go{version}\n"));
        let (_, _, status) = f.configure(&f.settings());
        assert_eq!(matches!(status, Status::Applied(_)), fits, "{version} {std_go:?} {cmd_go:?}: {status:?}");
    }
    // A development build: unknown, so `go` decides.
    let f = Fixture::new();
    write(&f.sdk.join("VERSION"), "devel go1.20-abc\n");
    assert!(matches!(f.configure(&f.settings()).2, Status::Applied(_)));
}

#[test]
fn substitutes_an_unbuilt_tree() {
    let f = Fixture::new();
    for auto_vendor in [true, false] {
        let mut settings = f.settings();
        settings.languages.go.modules.auto_vendor = auto_vendor;
        settings.languages.go.build_tags.custom = "integration".into();
        let (before, cfg, status) = f.configure(&settings);
        assert!(matches!(status, Status::Applied(Applied { toolexec: Some(_), .. })), "{status:?}");
        let tree = f.tree.to_string_lossy();
        assert_eq!(cfg.env["GOROOT"], tree);
        assert_eq!(cfg.env["GOTOOLCHAIN"], "local");
        assert_eq!(cfg.env[MARKER_VAR], tree);
        assert_eq!(cfg.env.get("PATH"), before.env.get("PATH"));
        let settings = cfg.settings.unwrap();
        let previous = before.settings.unwrap();
        assert_eq!(settings["env"], previous["env"]);
        assert_eq!(settings["buildFlags"], json!(["-tags=integration", f.flag(&f.sdk)]));
    }
}

/// Build output of the tree doesn't matter while the SDK's `go` runs.
#[test]
fn a_partly_built_tree_behind_the_sdk_changes_nothing() {
    let f = Fixture::new();
    executable(&f.tree.join("bin").join(crate::exe("go")), "");
    tools(&f.tree, &["compile"]);
    let (_, cfg, status) = f.configure(&f.settings());
    assert!(matches!(status, Status::Applied(Applied { toolexec: Some(_), .. })), "{status:?}");
    assert_eq!(cfg.settings.unwrap()["buildFlags"], json!([f.flag(&f.sdk)]));
}

#[test]
fn leaves_other_projects_alone() {
    let f = Fixture::new();
    let app = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/go-app");
    let settings = f.settings();
    let mut cfg = gopls();
    configure_server(&mut cfg, &app, &app, &settings);
    let before = cfg.clone();
    assert_eq!(configure_gopls(&mut cfg, &app, &app, &settings, Some(&f.helper)), None);
    assert_eq!(cfg, before);
    // No wrapper to run: a process that handles no `-toolexec`.
    let before = f.prepared(&settings);
    let mut cfg = before.clone();
    assert_eq!(configure_gopls(&mut cfg, &f.tree, &f.tree.join("src"), &settings, None), None);
    assert_eq!(cfg, before);
}

fn path_settings(f: &Fixture, dirs: &[PathBuf]) -> Settings {
    with_server(f.settings(), json!({ "env": { "PATH": joined(dirs) } }))
}

fn problem(f: &Fixture, settings: &Settings) -> (Problem, bool) {
    let (before, cfg, status) = f.configure(settings);
    assert_eq!(before, cfg, "{status:?}");
    match status {
        Status::Unavailable { problem, path_from_server_settings } => (problem, path_from_server_settings),
        other => panic!("{other:?}"),
    }
}

#[test]
fn judges_the_go_that_gopls_would_run() {
    let f = Fixture::new();
    let old_first = path_settings(&f, &[f.old.join("bin"), f.sdk.join("bin")]);
    assert_eq!(
        problem(&f, &old_first),
        (Problem::OldSdk { sdk: f.old.clone(), version: "1.25.8".into(), required: "1.26".into() }, true)
    );
    let new_first = path_settings(&f, &[f.sdk.join("bin"), f.old.join("bin")]);
    let (_, cfg, status) = f.configure(&new_first);
    let Status::Applied(applied) = status else { panic!("{status:?}") };
    assert_eq!(applied.version.as_deref(), Some("1.26.8"));
    assert_eq!(cfg.settings.unwrap()["buildFlags"], json!([f.flag(&f.sdk)]));
    // From the Go settings, the SDK to change is there.
    let mut old = Settings::default();
    old.languages.go.goroot = f.old.to_string_lossy().into_owned();
    assert!(matches!(problem(&f, &old), (Problem::OldSdk { .. }, false)));
}

#[cfg(unix)]
#[test]
fn follows_a_symlinked_go_to_its_sdk() {
    let f = Fixture::new();
    let bin = f.base.join("usr/bin");
    fs::create_dir_all(&bin).unwrap();
    std::os::unix::fs::symlink(f.sdk.join("bin/go"), bin.join("go")).unwrap();
    let (_, _, status) = f.configure(&path_settings(&f, &[bin]));
    let Status::Applied(applied) = status else { panic!("{status:?}") };
    assert_eq!(applied.toolexec.unwrap().0, f.sdk.join("pkg").join("tool"));
}

#[test]
fn reports_a_missing_go() {
    let f = Fixture::new();
    let empty = f.base.join("empty");
    fs::create_dir_all(&empty).unwrap();
    assert_eq!(problem(&f, &path_settings(&f, &[empty])), (Problem::NoGo, true));
}

#[cfg(unix)]
#[test]
fn never_runs_a_shim() {
    let f = Fixture::new();
    let count = f.base.join("count");
    let shim = f.base.join("shims/go");
    executable(&shim, &format!("#!/bin/sh\necho ran >> '{}'\n", count.display()));
    let (found, from_server) = problem(&f, &path_settings(&f, &[f.base.join("shims")]));
    assert_eq!(found, Problem::Shim { go: shim });
    assert!(from_server);
    assert!(!count.exists());
}

#[test]
fn checks_the_tools_of_the_installation_that_will_run() {
    let f = Fixture::new();
    fs::remove_file(f.sdk.join("pkg/tool/x").join(crate::exe("asm"))).unwrap();
    assert_eq!(problem(&f, &f.settings()).0, Problem::IncompleteSdk { sdk: f.sdk.clone() });
    fs::remove_dir_all(f.sdk.join("pkg")).unwrap();
    assert_eq!(problem(&f, &f.settings()).0, Problem::IncompleteSdk { sdk: f.sdk.clone() });

    let f = Fixture::new();
    executable(&f.tree.join("bin").join(crate::exe("go")), "");
    tools(&f.tree, &["compile", "cgo", "link"]);
    let tree_first = path_settings(&f, &[f.tree.join("bin"), f.sdk.join("bin")]);
    assert_eq!(problem(&f, &tree_first).0, Problem::IncompleteTree);
}

/// No `VERSION` in the tree: a built `master` may have none.
#[test]
fn gives_the_trees_own_go_the_environment_only() {
    let f = Fixture::new();
    executable(&f.tree.join("bin").join(crate::exe("go")), "");
    tools(&f.tree, &TOOLS);
    let (before, cfg, status) = f.configure(&path_settings(&f, &[f.tree.join("bin"), f.sdk.join("bin")]));
    assert!(matches!(status, Status::Applied(Applied { toolexec: None, version: None, .. })), "{status:?}");
    // `configure_server` had set the SDK.
    assert_eq!(before.env["GOROOT"], f.sdk.to_string_lossy());
    assert_eq!(cfg.env["GOROOT"], f.tree.to_string_lossy());
    assert_eq!(cfg.env["GOTOOLCHAIN"], "local");
    assert_eq!(cfg.settings, before.settings);
}

fn assert_skipped(f: &Fixture, settings: &Settings, what: &str) {
    let (before, cfg, status) = f.configure(settings);
    assert!(matches!(status, Status::Skipped(_)), "{what}: {status:?}");
    assert_eq!(before, cfg, "{what}");
}

/// Each place a user can write a gopls environment variable.
fn places(f: &Fixture, name: &str, value: &str) -> Vec<(String, Settings)> {
    let env = json!({ name: value });
    let mut cases: Vec<(String, Settings)> = [
        json!({ "env": env }),
        json!({ "settings": { "env": env } }),
        json!({ "settings": { "gopls": { "env": env } } }),
        json!({ "settings": { "settings": { "gopls": { "env": env } } } }),
        json!({ "settings": { "gopls": { "build.env": env } } }),
        json!({ "initializationOptions": { "env": env }, "settings": { "gopls": {} } }),
        json!({ "initializationOptions": { "env": env }, "settings": { "settings": { "gopls": {} } } }),
    ]
    .into_iter()
    .map(|v| (v.to_string(), with_server(f.settings(), v)))
    .collect();
    for block in [None, Some(json!({ "settings": { "gopls": {} } }))] {
        let mut settings = f.settings();
        settings.languages.go.modules.env.insert(name.into(), value.into());
        let what = format!("modules.env with {block:?}");
        if let Some(block) = block {
            settings = with_server(settings, block);
        }
        cases.push((what, settings));
    }
    cases
}

#[test]
fn leaves_hand_set_variables_alone() {
    let f = Fixture::new();
    for (name, value) in [
        ("GOROOT", "/opt/go"),
        ("GOTOOLCHAIN", "auto"),
        ("GOTOOLCHAIN", "go1.27.3"),
        ("GOFLAGS", "-toolexec=/opt/wrap"),
        ("GOFLAGS", "-mod=mod -toolexec='/a b/x'"),
        ("GOFLAGS", "'--toolexec=/a b/x'"),
    ] {
        for (what, settings) in places(&f, name, value) {
            assert_skipped(&f, &settings, &format!("{name}={value} in {what}"));
        }
    }
}

#[test]
fn leaves_a_hand_set_wrapper_in_build_flags_alone() {
    let f = Fixture::new();
    for flags in [json!(["-toolexec=/x"]), json!(["--toolexec=/x"]), json!(["-toolexec", "/x"])] {
        for value in [
            json!({ "settings": { "buildFlags": flags } }),
            json!({ "settings": { "gopls": { "buildFlags": flags } } }),
            json!({ "settings": { "gopls": { "build.buildFlags": flags } } }),
            json!({ "initializationOptions": { "buildFlags": flags }, "settings": { "gopls": {} } }),
        ] {
            assert_skipped(&f, &with_server(f.settings(), value.clone()), &value.to_string());
        }
    }
    let twice = json!({ "settings": { "gopls": { "buildFlags": [], "build.buildFlags": [] } } });
    assert_skipped(&f, &with_server(f.settings(), twice), "two names");
    // The flat settings already hold `buildFlags` from `configure_server`.
    let init = json!({ "initializationOptions": { "build.buildFlags": ["-tags=x"] } });
    assert_skipped(&f, &with_server(f.settings(), init), "two names with initializationOptions");
}

#[test]
fn other_variables_and_flags_keep_the_substitution() {
    let f = Fixture::new();
    for (name, value) in [("GOTOOLCHAIN", "local"), ("GOFLAGS", "-mod=vendor"), ("GOFLAGS", "-tags=toolexec")] {
        for (what, settings) in places(&f, name, value) {
            let (_, cfg, status) = f.configure(&settings);
            assert!(matches!(status, Status::Applied(_)), "{name}={value} in {what}: {status:?}");
            assert!(all_settings(&cfg).to_string().contains(TOOLEXEC_FLAG), "{what}");
        }
    }
}

#[test]
fn writes_the_flag_into_the_block_gopls_is_answered_with() {
    let f = Fixture::new();
    let flag = f.flag(&f.sdk);
    let user = json!(["-tags=x"]);
    for (value, pointer) in [
        (json!({ "settings": { "buildFlags": user } }), "/buildFlags"),
        (json!({ "settings": { "gopls": { "buildFlags": user } } }), "/gopls/buildFlags"),
        (json!({ "settings": { "settings": { "gopls": { "buildFlags": user } } } }), "/settings/gopls/buildFlags"),
        (json!({ "initializationOptions": { "buildFlags": user }, "settings": { "gopls": {} } }), "/gopls/buildFlags"),
    ] {
        let (_, cfg, _) = f.configure(&with_server(f.settings(), value.clone()));
        assert_eq!(all_settings(&cfg).pointer(pointer), Some(&json!(["-tags=x", flag])), "{value}");
    }

    let dotted = json!({ "settings": { "gopls": { "build.buildFlags": ["-tags=integration"] } } });
    let (before, cfg, _) = f.configure(&with_server(f.settings(), dotted));
    let mut expected = all_settings(&before);
    expected["gopls"]["build.buildFlags"] = json!(["-tags=integration", flag]);
    assert_eq!(all_settings(&cfg), expected);
    assert_eq!(cfg.initialization_options, before.initialization_options);

    let emptied = json!({
        "initializationOptions": { "buildFlags": ["-toolexec=/x"] },
        "settings": { "gopls": { "buildFlags": [] } }
    });
    let (_, cfg, _) = f.configure(&with_server(f.settings(), emptied));
    assert_eq!(all_settings(&cfg).pointer("/gopls/buildFlags"), Some(&json!([flag])));
}

/// `reconfigure` restarts gopls only when the process environment differs.
#[test]
fn turning_the_substitution_off_and_on_changes_the_environment() {
    let f = Fixture::new();
    let (_, on, _) = f.configure(&f.settings());
    let by_hand = with_server(f.settings(), json!({ "env": { "GOROOT": f.sdk } }));
    assert_ne!(f.configure(&by_hand).1.env, on.env);
    let same = with_server(
        f.settings(),
        json!({ "env": { "GOROOT": f.tree, "GOTOOLCHAIN": "local" }, "settings": { "gopls": {} } }),
    );
    assert_skipped(&f, &same, "the values the substitution sets");
    assert_ne!(f.configure(&same).1.env, on.env);
}

/// The install mise pins is put first on `PATH`, ahead of a shim.
#[test]
fn uses_the_sdk_mise_pins_without_a_goroot_setting() {
    let f = Fixture::new();
    write(&f.tree.join("mise.toml"), &format!("[tools]\ngo = \"path:{}\"\n", f.sdk.display()));
    let (_, _, status) = f.configure(&Settings::default());
    let Status::Applied(applied) = status else { panic!("{status:?}") };
    assert_eq!(applied.toolexec.unwrap().0, f.sdk.join("pkg").join("tool"));
}

#[test]
fn quotes_paths_for_go() {
    let q = |p: &str| quote(Path::new(p));
    assert_eq!(q("/a b/x").as_deref(), Some("'/a b/x'"));
    assert_eq!(q("/a's/x").as_deref(), Some("\"/a's/x\""));
    assert_eq!(q("/a\"s/x").as_deref(), Some("'/a\"s/x'"));
    assert_eq!(q("/a's\"/x"), None);
    assert_eq!(toolexec_flag(Path::new("/a's\"/x"), Path::new("/t"), Path::new("/s")), None);
    assert_eq!(
        toolexec_flag(Path::new("/a b/ide"), Path::new("/t/pkg/tool"), Path::new("/s/pkg/tool")).unwrap(),
        "-toolexec='/a b/ide' --openidea-go-toolexec '/t/pkg/tool' '/s/pkg/tool'"
    );
}

#[test]
fn redirects_only_the_trees_tools() {
    let sdk = Path::new("/sdk/pkg/tool");
    let to = |tool, windows| sdk_tool(tool, "/tree/pkg/tool", sdk, windows);
    assert_eq!(to("/tree/pkg/tool/x/compile", false), Some(sdk.join("x").join("compile")));
    for other in ["clang", "/usr/bin/clang", "/tree/pkg/tool/compile", "/other/pkg/tool/x/compile"] {
        assert_eq!(to(other, false), None, "{other}");
    }
    assert_eq!(to("/Tree/pkg/tool/x/compile", false), None);
    let windows = sdk_tool(r"c:\tree\pkg\tool\windows_amd64\compile.exe", "C:/Tree/pkg/tool", sdk, true);
    assert_eq!(windows, Some(sdk.join("windows_amd64").join("compile.exe")));
}
