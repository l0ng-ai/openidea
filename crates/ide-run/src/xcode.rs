//! Xcode schemes read straight from the `.xcscheme` files of the `.xcodeproj` / `.xcworkspace`
//! bundles at a project root. `xcodebuild -list` would also know the schemes Xcode autocreates for
//! projects without any, but it takes a second or two, too slow for detection.

use quick_xml::{Reader, XmlVersion, events::Event};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct XcodeScheme {
    pub name: String,
    /// The `.xcodeproj` or `.xcworkspace` the scheme belongs to.
    pub container: PathBuf,
    /// False for a scheme only found under `xcuserdata/` (not shared with the team).
    pub shared: bool,
    pub launch_configuration: Option<String>,
    pub test_configuration: Option<String>,
    /// The `LaunchAction`'s enabled command-line arguments, each as Xcode stores it (one entry may
    /// hold several shell words).
    pub arguments: Vec<String>,
    /// The `LaunchAction`'s enabled environment variables.
    pub environment: Vec<(String, String)>,
    /// The `.xctestplan` files the `TestAction` references.
    pub test_plans: Vec<PathBuf>,
    pub default_test_plan: Option<PathBuf>,
    /// The `TestAction` runs something: a test plan, or a testable that is not skipped.
    pub has_tests: bool,
}

/// The schemes of every `.xcodeproj` / `.xcworkspace` directly in `root`, sorted by container
/// and then by name. Unreadable or malformed scheme files are skipped.
pub fn schemes(root: &Path) -> Vec<XcodeScheme> {
    let Ok(entries) = fs::read_dir(root) else { return Vec::new() };
    let mut containers: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && p.extension().is_some_and(|ext| ext == "xcodeproj" || ext == "xcworkspace"))
        .collect();
    containers.sort();
    containers.iter().flat_map(|c| container_schemes(c)).collect()
}

fn container_schemes(container: &Path) -> Vec<XcodeScheme> {
    let mut out: Vec<XcodeScheme> = Vec::new();
    let mut add = |dir: PathBuf, shared: bool| {
        let Ok(entries) = fs::read_dir(dir) else { return };
        let mut files: Vec<PathBuf> =
            entries.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "xcscheme")).collect();
        files.sort();
        for file in files {
            let Some(name) = file.file_stem().and_then(|s| s.to_str()) else { continue };
            // A shared scheme wins over a personal copy of the same name.
            if out.iter().any(|s| s.name == name) {
                continue;
            }
            let Some(xml) = fs::read_to_string(&file).ok() else { continue };
            if let Some(mut scheme) = parse_scheme(&xml, container) {
                scheme.name = name.to_owned();
                scheme.shared = shared;
                out.push(scheme);
            }
        }
    };
    add(container.join("xcshareddata/xcschemes"), true);
    if let Ok(users) = fs::read_dir(container.join("xcuserdata")) {
        let mut users: Vec<PathBuf> = users.flatten().map(|e| e.path()).collect();
        users.sort();
        for user in users {
            add(user.join("xcschemes"), false);
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Parses one `.xcscheme` file. `name` and `shared` are left for the caller, which knows the file.
pub fn parse_scheme(xml: &str, container: &Path) -> Option<XcodeScheme> {
    let mut scheme = XcodeScheme { container: container.to_owned(), ..Default::default() };
    let mut reader = Reader::from_str(xml);
    let mut stack: Vec<String> = Vec::new();
    let mut seen_root = false;
    loop {
        let event = reader.read_event().ok()?;
        let empty = matches!(event, Event::Empty(_));
        match event {
            Event::Start(tag) | Event::Empty(tag) => {
                let name = tag.local_name().as_ref().to_owned();
                if stack.is_empty() {
                    if seen_root || name != "Scheme" {
                        return None;
                    }
                    seen_root = true;
                }
                let attr = |key: &str| -> Option<String> {
                    tag.attributes()
                        .flatten()
                        .find(|a| a.key.as_ref() == key)
                        .and_then(|a| a.normalized_value(XmlVersion::Implicit1_0).ok().map(|v| v.into_owned()))
                };
                let enabled = || attr("isEnabled").as_deref() == Some("YES");
                let action = stack.get(1).map(String::as_str);
                match (action, name.as_str()) {
                    (None, "LaunchAction") => scheme.launch_configuration = attr("buildConfiguration"),
                    (None, "TestAction") => scheme.test_configuration = attr("buildConfiguration"),
                    (Some("LaunchAction"), "CommandLineArgument") if enabled() => {
                        scheme.arguments.extend(attr("argument"));
                    }
                    (Some("LaunchAction"), "EnvironmentVariable") if enabled() => {
                        if let Some(key) = attr("key") {
                            scheme.environment.push((key, attr("value").unwrap_or_default()));
                        }
                    }
                    (Some("TestAction"), "TestableReference") if attr("skipped").as_deref() != Some("YES") => {
                        scheme.has_tests = true;
                    }
                    (Some("TestAction"), "TestPlanReference") => {
                        scheme.has_tests = true;
                        if let Some(plan) = attr("reference").map(|r| resolve(&r, container)) {
                            if attr("default").as_deref() == Some("YES") {
                                scheme.default_test_plan = Some(plan.clone());
                            }
                            scheme.test_plans.push(plan);
                        }
                    }
                    _ => {}
                }
                if !empty {
                    stack.push(name);
                }
            }
            Event::End(_) => {
                stack.pop()?;
            }
            Event::Eof => return (seen_root && stack.is_empty()).then_some(scheme),
            _ => {}
        }
    }
}

/// Resolves a scheme file reference such as `container:Tests/All.xctestplan`, which is relative
/// to the folder holding the `.xcodeproj` / `.xcworkspace`.
fn resolve(reference: &str, container: &Path) -> PathBuf {
    match reference.split_once(':') {
        Some(("absolute", path)) => PathBuf::from(path),
        Some((_, path)) => container.parent().unwrap_or(container).join(path),
        None => container.parent().unwrap_or(container).join(reference),
    }
}

/// Completes an `xcodebuild test` launch: a simulator destination unless the configuration names
/// one, and a fresh `-resultBundlePath` under `bundles` (xcodebuild refuses an existing one). The
/// bundles of this configuration's earlier runs are removed.
pub fn prepare_test(config: &mut crate::RunConfig, bundles: &Path) -> std::io::Result<()> {
    if !config.args.iter().any(|a| a == "-destination")
        && let Some(udid) = default_simulator()
    {
        config.args.extend(["-destination".to_owned(), format!("id={udid}")]);
    }
    if let Some(at) = config.args.iter().position(|a| a == "-resultBundlePath") {
        config.args.drain(at..(at + 2).min(config.args.len()));
    }
    let prefix: String = config.id.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    fs::create_dir_all(bundles)?;
    for entry in fs::read_dir(bundles)?.flatten() {
        if entry.file_name().to_string_lossy().starts_with(&format!("{prefix}-")) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
    let bundle = bundles.join(format!("{prefix}-{stamp}.xcresult"));
    config.args.extend(["-resultBundlePath".to_owned(), bundle.to_string_lossy().into_owned()]);
    Ok(())
}

/// The booted iOS simulator, otherwise the first iPhone of the newest iOS runtime.
// Local stand-in until the run configurations' simulator choice (#6665 C1/C2) can be shared.
fn default_simulator() -> Option<String> {
    let mut cmd = std::process::Command::new("xcrun");
    cmd.args(["simctl", "list", "devices", "available", "-j"]);
    let out = ide_core::process::prepare(&mut cmd).output().ok()?;
    pick_simulator(&String::from_utf8_lossy(&out.stdout))
}

fn pick_simulator(json: &str) -> Option<String> {
    let devices: serde_json::Value = serde_json::from_str(json).ok()?;
    let mut runtimes: Vec<(Vec<u32>, &Vec<serde_json::Value>)> = devices
        .get("devices")?
        .as_object()?
        .iter()
        .filter_map(|(runtime, list)| {
            let version = runtime.strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-")?;
            Some((version.split('-').filter_map(|n| n.parse().ok()).collect(), list.as_array()?))
        })
        .collect();
    runtimes.sort_by(|a, b| b.0.cmp(&a.0));
    let all = || runtimes.iter().flat_map(|(_, list)| list.iter());
    let field = |d: &serde_json::Value, key: &str| d.get(key).and_then(|v| v.as_str()).unwrap_or_default().to_owned();
    all()
        .find(|d| field(d, "state") == "Booted")
        .or_else(|| all().find(|d| field(d, "name").starts_with("iPhone")))
        .map(|d| field(d, "udid"))
        .filter(|udid| !udid.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixtures() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/xcode")
    }

    #[test]
    fn reads_shared_and_personal_schemes_of_each_container() {
        let root = fixtures();
        let found = schemes(&root);
        let names: Vec<_> =
            found.iter().map(|s| (s.container.file_name().unwrap().to_str().unwrap(), &*s.name, s.shared)).collect();
        // `Broken.xcscheme` is skipped; the personal `App` copy loses to the shared one.
        assert_eq!(
            names,
            [
                ("App.xcodeproj", "App", true),
                ("App.xcodeproj", "Scratch", false),
                ("App.xcworkspace", "Everything", true)
            ]
        );

        let app = &found[0];
        assert_eq!(app.container, root.join("App.xcodeproj"));
        assert_eq!(app.launch_configuration.as_deref(), Some("Staging"));
        assert_eq!(app.test_configuration.as_deref(), Some("Debug"));
        // Disabled entries and the TestAction's own arguments are left out; entities are decoded.
        assert_eq!(app.arguments, ["-com.apple.CoreData.SQLDebug 1", "--name=\"A & B\""]);
        assert_eq!(app.environment, [("API_HOST".to_owned(), "localhost:8080".to_owned())]);
        assert_eq!(app.test_plans, [root.join("Tests/Unit.xctestplan"), root.join("Tests/All.xctestplan")]);
        assert_eq!(app.default_test_plan, Some(root.join("Tests/All.xctestplan")));

        let scratch = &found[1];
        assert_eq!(scratch.launch_configuration.as_deref(), Some("Debug"));
        assert_eq!(scratch.test_configuration, None);
        assert!(scratch.arguments.is_empty() && scratch.test_plans.is_empty());

        let everything = &found[2];
        assert_eq!(everything.default_test_plan, Some(PathBuf::from("/tmp/Shared.xctestplan")));
        assert_eq!(everything.launch_configuration, None);
    }

    #[test]
    fn rejects_files_that_are_not_schemes() {
        let c = Path::new("A.xcodeproj");
        assert_eq!(parse_scheme("not xml <", c), None);
        assert_eq!(parse_scheme("<Workspace/>", c), None);
        assert_eq!(parse_scheme("<Scheme><LaunchAction>", c), None);
        assert!(parse_scheme("<Scheme/>", c).is_some());
    }

    #[test]
    fn a_test_action_has_tests_when_a_testable_is_not_skipped() {
        let c = Path::new("A.xcodeproj");
        let scheme = |testables: &str| {
            parse_scheme(&format!("<Scheme><TestAction><Testables>{testables}</Testables></TestAction></Scheme>"), c)
                .unwrap()
                .has_tests
        };
        assert!(!scheme(""));
        assert!(!scheme(r#"<TestableReference skipped = "YES"/>"#));
        assert!(scheme(r#"<TestableReference skipped = "YES"/><TestableReference skipped = "NO"/>"#));
    }

    #[test]
    fn picks_the_booted_simulator_then_the_newest_iphone() {
        let list = |booted: &str| {
            format!(
                r#"{{"devices": {{
                    "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [{{"name": "iPhone 16", "udid": "OLD", "state": "{booted}"}}],
                    "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
                        {{"name": "iPad Air", "udid": "PAD", "state": "Shutdown"}},
                        {{"name": "iPhone 18", "udid": "NEW", "state": "Shutdown"}}],
                    "com.apple.CoreSimulator.SimRuntime.watchOS-12-0": [{{"name": "Watch", "udid": "W", "state": "Booted"}}]
                }}}}"#
            )
        };
        assert_eq!(pick_simulator(&list("Booted")).as_deref(), Some("OLD"));
        assert_eq!(pick_simulator(&list("Shutdown")).as_deref(), Some("NEW"));
        assert_eq!(pick_simulator("{}"), None);
    }

    #[test]
    fn a_test_launch_gets_a_fresh_result_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("xcode_test_A-1.xcresult");
        let other = dir.path().join("xcode_test_B-1.xcresult");
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&other).unwrap();
        let mut config = crate::RunConfig {
            id: "xcode:test:A".into(),
            name: String::new(),
            kind: "xcode-test".into(),
            command: "xcodebuild".into(),
            args: ["test", "-destination", "id=X", "-resultBundlePath", "/tmp/r.xcresult"].map(String::from).into(),
            cwd: None,
            env: Default::default(),
            detected: true,
            is_test: true,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        };
        prepare_test(&mut config, dir.path()).unwrap();
        assert_eq!(config.args[..3], ["test", "-destination", "id=X"]);
        assert_eq!(config.args[3], "-resultBundlePath");
        assert!(config.args[4].contains("xcode_test_A-") && config.args[4].ends_with(".xcresult"));
        assert_eq!(config.args.len(), 5);
        assert!(!old.exists() && other.exists());
    }

    #[test]
    fn a_root_without_xcode_projects_has_no_schemes() {
        assert!(schemes(&fixtures().join("App.xcodeproj")).is_empty());
        assert!(schemes(Path::new("/nonexistent")).is_empty());
    }
}
