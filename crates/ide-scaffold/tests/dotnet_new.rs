//! The .NET generator with the real `dotnet` CLI: the installed templates and their options become
//! form fields, and creating a project passes the chosen options on. Skipped without `dotnet`,
//! unless `CI` is set, which installs it.

use ide_core::CancellationToken;
use ide_scaffold::{CreateRequest, FieldKind, Values, create, options};
use std::process::Command;

fn has_dotnet() -> bool {
    let found = ide_core::process::find_executable("dotnet", &std::env::var_os("PATH").unwrap_or_default());
    assert!(found.is_some() || std::env::var_os("CI").is_none(), "CI must install the .NET SDK");
    found.is_some()
}

fn values(pairs: &[(&str, &str)]) -> Values {
    pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

#[test]
fn installed_templates_and_their_options_are_listed() {
    if !has_dotnet() {
        return;
    }
    let fields = options("dotnet", &Values::new(), &CancellationToken::new()).unwrap();
    let template = fields.iter().find(|f| f.id == "template").unwrap();
    let FieldKind::Choice { options: templates, .. } = &template.kind else { panic!() };
    let shorts: Vec<&str> = templates.iter().map(|t| t.value.as_str()).collect();
    for expected in ["console", "classlib", "webapi", "mvc", "blazor", "xunit", "worker", "grpc"] {
        assert!(shorts.contains(&expected), "{expected} is not listed: {shorts:?}");
    }
    assert_eq!(template.default, "console");
    let aot = fields.iter().find(|f| f.id == "opt:console:aot").expect("console --aot");
    assert!(matches!(aot.kind, FieldKind::Checkbox));
    assert!(fields.iter().any(|f| f.id == "opt:webapi:auth" && matches!(f.kind, FieldKind::Choice { .. })));
    assert!(fields.iter().any(|f| f.id == "opt:console:language"));
    // The F# console template has no `--aot`.
    let shown = &fields.iter().find(|f| f.id == "opt:console:aot").unwrap().visible["opt:console:language"];
    assert!(shown.contains(&"C#".to_owned()) && !shown.contains(&"F#".to_owned()), "{shown:?}");
    // Everything shown belongs to a listed template.
    for f in fields.iter().filter(|f| f.id.starts_with("opt:")) {
        assert!(shorts.contains(&f.visible["template"][0].as_str()), "{}", f.id);
    }
}

fn scaffold(template: &str, extra: &[(&str, &str)]) -> std::path::PathBuf {
    let tmp = tempfile::tempdir().unwrap();
    let mut pairs = vec![("template", template), ("solution", "false"), ("opt:console:no-restore", "true")];
    pairs.extend_from_slice(extra);
    let req = CreateRequest {
        generator: "dotnet".into(),
        location: tmp.path().to_path_buf().into(),
        name: "App".into(),
        git: false,
        values: values(&pairs),
    };
    let dir = create(&req, None, &CancellationToken::new(), &|_| {}).unwrap_or_else(|e| panic!("{}", e.message));
    // Keep the project past the temp dir's removal by moving it to a sibling folder.
    let kept = std::env::temp_dir().join(format!("openidea-dotnet-new-test-{}-{template}", std::process::id()));
    let _ = std::fs::remove_dir_all(&kept);
    fs_extra_copy(&dir, &kept);
    kept
}

fn fs_extra_copy(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            fs_extra_copy(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

#[test]
fn chosen_options_reach_dotnet_new() {
    if !has_dotnet() {
        return;
    }
    let console = scaffold(
        "console",
        &[("opt:console:aot", "true"), ("opt:console:language", "C#"), ("opt:console:framework", "net10.0")],
    );
    let project = std::fs::read_to_string(console.join("App.csproj")).unwrap();
    assert!(project.contains("PublishAot"), "{project}");
    let _ = std::fs::remove_dir_all(console);
    let fsharp = scaffold("console", &[("opt:console:language", "F#")]);
    assert!(fsharp.join("App.fsproj").is_file());
    let _ = std::fs::remove_dir_all(fsharp);

    // Explicit defaults of a template with many options are accepted too.
    let fields = options("dotnet", &Values::new(), &CancellationToken::new()).unwrap();
    let mut all: Vec<(String, String)> = fields
        .iter()
        .filter(|f| f.id.starts_with("opt:webapi:") && !f.id.ends_with(":language"))
        .map(|f| (f.id.clone(), f.default.clone()))
        .collect();
    all.push(("opt:webapi:no-restore".into(), "true".into()));
    let extra: Vec<(&str, &str)> = all.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let webapi = scaffold("webapi", &extra);
    assert!(webapi.join("App.csproj").is_file());
    let _ = std::fs::remove_dir_all(webapi);
}

fn sdks() -> Vec<String> {
    let out = Command::new("dotnet").arg("--list-sdks").output().unwrap();
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.split_whitespace().next())
        .map(str::to_owned)
        .collect()
}

/// A parent folder pinned (`global.json`) to an older SDK than the newest one, and "Automatic" in
/// the form: the defaults shown come from the newest SDK, the project is made by the pinned one.
#[test]
fn a_parent_global_json_that_pins_an_older_sdk_still_creates_the_project() {
    if !has_dotnet() {
        return;
    }
    let mut installed = sdks();
    installed.sort_by_key(|v| v.split('.').filter_map(|p| p.parse::<u32>().ok()).collect::<Vec<_>>());
    let (Some(oldest), Some(newest)) = (installed.first(), installed.last()) else { return };
    if oldest.split('.').next() == newest.split('.').next() {
        return;
    }
    let parent = tempfile::tempdir().unwrap();
    let pin = format!("{{\"sdk\":{{\"version\":\"{oldest}\",\"rollForward\":\"latestFeature\"}}}}");
    std::fs::write(parent.path().join("global.json"), pin).unwrap();
    let fields = options("dotnet", &Values::new(), &CancellationToken::new()).unwrap();
    // The form's values: every shown option of the template at its default.
    let mut given = vec![("template", "webapi".to_owned()), ("solution", "false".to_owned())];
    given.push(("opt:webapi:no-restore", "true".to_owned()));
    for f in fields.iter().filter(|f| f.id.starts_with("opt:webapi:") && f.id != "opt:webapi:no-restore") {
        given.push((f.id.as_str(), f.default.clone()));
    }
    let req = CreateRequest {
        generator: "dotnet".into(),
        location: parent.path().to_path_buf().into(),
        name: "App".into(),
        git: false,
        values: given.into_iter().map(|(k, v)| (k.to_owned(), v)).collect(),
    };
    let dir = create(&req, None, &CancellationToken::new(), &|_| {}).unwrap_or_else(|e| panic!("{}", e.message));
    assert!(dir.join("App.csproj").is_file());
}
