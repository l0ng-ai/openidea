//! Xcode schemes read straight from the `.xcscheme` files of the `.xcodeproj` / `.xcworkspace`
//! bundles at a project root. A project without any (a new or XcodeGen project whose schemes
//! Xcode autocreates) gets one per target, read from its `project.pbxproj`.
//!
//! A scheme's run configuration builds it for the iOS Simulator and launches the app there with
//! `simctl`, for a connected iPhone or iPad and launches it there with `devicectl`, or, for a
//! macOS app, builds it for the Mac and runs its executable;
//! [`prepare`] turns the configuration into that process when it starts.

use ide_core::cli_process::{CliTool, Decoding};
use ide_core::{CancellationToken, IdeError, IdeResult};
use quick_xml::{Reader, XmlVersion, events::Event};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct XcodeScheme {
    pub name: String,
    /// The `.xcodeproj` or `.xcworkspace` the scheme belongs to.
    pub container: PathBuf,
    /// False for a scheme only found under `xcuserdata/` (not shared with the team), or one Xcode
    /// autocreates.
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

/// The `.xcworkspace` in `root` that its projects are built through. CocoaPods, Tuist and
/// SwiftPM-workspace projects link their dependencies only in the workspace, which often has no
/// schemes of its own, so the projects' schemes are built through it too. Without a `Podfile`
/// only a workspace that is named after an `.xcodeproj` in `root`, or that references one
/// ([`references_project`]), counts: a leftover or unrelated workspace would lack the schemes.
/// With a `Podfile` it is the one `pod install` wrote: named after a project, else the first by
/// name (the frontend's `podsWorkspace` in `src/features/run/cocoapodsActions.ts`).
pub fn root_workspace(root: &Path) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = fs::read_dir(root).ok()?.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    let has_ext = |p: &Path, ext: &str| p.extension().is_some_and(|e| e == ext);
    let projects: Vec<&PathBuf> = dirs.iter().filter(|p| has_ext(p, "xcodeproj")).collect();
    let workspaces: Vec<&PathBuf> = dirs.iter().filter(|p| has_ext(p, "xcworkspace")).collect();
    let named = workspaces.iter().find(|w| projects.iter().any(|p| p.file_stem() == w.file_stem()));
    if root.join("Podfile").is_file() {
        return named.or(workspaces.first()).map(|w| (*w).clone());
    }
    let names: Vec<&str> = projects.iter().filter_map(|p| p.file_name()?.to_str()).collect();
    named.or_else(|| workspaces.iter().find(|w| references_project(w, &names))).map(|w| (*w).clone())
}

/// Whether the workspace's `contents.xcworkspacedata` has a `FileRef` to one of `projects` (bundle
/// names in the workspace's own folder), as `group:App.xcodeproj` or `container:App.xcodeproj`.
fn references_project(workspace: &Path, projects: &[&str]) -> bool {
    let Ok(data) = fs::read_to_string(workspace.join("contents.xcworkspacedata")) else { return false };
    data.split("location").skip(1).filter_map(|rest| rest.split('"').nth(1)).any(|location| {
        let path = location.strip_prefix("group:").or_else(|| location.strip_prefix("container:"));
        path.map(|p| p.trim_start_matches("./")).is_some_and(|p| projects.contains(&p))
    })
}

/// The `Pods/` folder of a CocoaPods project: its `Pods.xcodeproj` is generated, not the app.
pub fn is_pods_dir(dir: &Path) -> bool {
    dir.file_name().is_some_and(|n| n == "Pods") && dir.parent().is_some_and(|p| p.join("Podfile").is_file())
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
    if out.is_empty() && container.join("project.pbxproj").is_file() {
        out = autocreated_schemes(container);
    }
    out
}

/// The schemes Xcode autocreates for a project without `.xcscheme` files: one per target other
/// than a test bundle (which the app's scheme tests), named after it, as `xcodebuild -list` names
/// them. Read from `project.pbxproj` rather than asked of `xcodebuild -list`, which resolves the
/// project's Swift packages first: seconds online, and a hang behind an unreachable network.
/// They have no settings of their own: Xcode builds them with its defaults.
fn autocreated_schemes(project: &Path) -> Vec<XcodeScheme> {
    let Ok(pbxproj) = fs::read_to_string(project.join("project.pbxproj")) else { return Vec::new() };
    target_schemes(&pbxproj)
        .into_iter()
        .map(|name| XcodeScheme { name, container: project.to_owned(), ..Default::default() })
        .collect()
}

/// The names of the non-test targets in a `project.pbxproj` as Xcode, XcodeGen, Tuist and
/// CocoaPods write it: an object per target in the `PBX…Target` sections, one key per line.
/// Sorted, as `xcodebuild -list` sorts schemes.
fn target_schemes(pbxproj: &str) -> Vec<String> {
    let unquote = |v: &str| {
        let v = v.trim().trim_end_matches(';').trim();
        v.strip_prefix('"').and_then(|v| v.strip_suffix('"')).map_or_else(|| v.to_owned(), |v| v.replace("\\\"", "\""))
    };
    let mut names = Vec::new();
    let (mut in_section, mut in_list) = (false, false);
    let (mut name, mut is_test) = (None, false);
    for line in pbxproj.lines().map(str::trim) {
        if let Some(section) = line.strip_prefix("/* Begin ") {
            in_section =
                ["PBXNativeTarget ", "PBXAggregateTarget ", "PBXLegacyTarget "].iter().any(|t| section.starts_with(t));
        } else if line.starts_with("/* End ") {
            in_section = false;
        } else if !in_section {
        } else if in_list {
            in_list = line != ");";
        } else if line.ends_with("= (") {
            in_list = true;
        } else if line == "};" {
            names.extend(name.take().filter(|_| !is_test));
            is_test = false;
        } else if let Some(value) = line.strip_prefix("name = ") {
            name = Some(unquote(value));
        } else if let Some(value) = line.strip_prefix("productType = ") {
            is_test = [".unit-test", ".ui-testing"].iter().any(|t| unquote(value).ends_with(t));
        }
    }
    names.sort();
    names.dedup();
    names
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
/// bundles of this configuration's earlier runs are removed. Run with Coverage names the bundle
/// itself in [`RESULT_BUNDLE_PARAM`]. `xcodebuild` runs with [`XCODEBUILD_ENV`].
pub fn prepare_test(config: &mut crate::RunConfig, dir: &Path, bundles: &Path) -> std::io::Result<()> {
    if !config.args.iter().any(|a| a == "-destination")
        && let Some(udid) = default_simulator(dir)
    {
        config.args.extend(["-destination".to_owned(), format!("id={udid}")]);
    }
    set_xcodebuild_env(&mut config.env);
    if let Some(at) = config.args.iter().position(|a| a == "-resultBundlePath") {
        config.args.drain(at..(at + 2).min(config.args.len()));
    }
    if let Some(bundle) = config.extras.params.get(RESULT_BUNDLE_PARAM).cloned() {
        config.args.extend(["-resultBundlePath".to_owned(), bundle]);
        return Ok(());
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

/// The booted iOS simulator, otherwise the first iPhone of the newest iOS runtime. `dir` (inside
/// the project) picks the project's Xcode.
pub fn default_simulator(dir: &Path) -> Option<String> {
    let mut cmd = std::process::Command::new("xcrun");
    cmd.args(["simctl", "list", "devices", "available", "-j"]).current_dir(dir);
    let out = ide_core::process::prepare(&mut cmd).output().ok()?;
    pick_simulator(&String::from_utf8_lossy(&out.stdout))
}

/// The same rule as the toolbar's default (`currentIosSimulator`), over the same ordering.
fn pick_simulator(json: &str) -> Option<String> {
    let list = crate::simulator::parse_list(json).ok()?;
    list.iter()
        .find(|d| d.state == "Booted")
        .or_else(|| list.iter().find(|d| d.name.starts_with("iPhone")))
        .map(|d| d.udid.clone())
}

/// The run configuration parameter that holds the simulator's UDID. Empty means
/// [`default_simulator`]: the one place a device selector can feed its choice into.
/// [`MAC`] runs an app that supports both on the Mac instead.
pub const SIMULATOR_PARAM: &str = "simulator";
/// The result bundle an `xcodebuild test` launch writes, when the caller reads it afterwards.
pub const RESULT_BUNDLE_PARAM: &str = "resultBundle";

/// Set (to anything but empty) by Debug: the app is launched suspended
/// (`simctl launch --wait-for-debugger`) until the debugger attaches to the pid simctl prints.
pub const WAIT_FOR_DEBUGGER_PARAM: &str = "waitForDebugger";

/// The [`SIMULATOR_PARAM`] value that runs a multiplatform app on the Mac.
pub const MAC: &str = "macos";

/// The `xcodebuild` arguments that pick what is built, and where, for a `kind = "xcode"`
/// configuration: its `container`, `scheme` and `configuration` params and the `-destination`
/// (`id=<udid>`, `platform=macOS`; None leaves it to the scheme). There is no `-derivedDataPath`:
/// a run builds where Xcode does, so Xcode's builds and the IDE's share one build folder, and the
/// build log that xcode-build-server's `build_root` reads (`buildServer.json`) is the latest of either.
pub fn build_args(params: &BTreeMap<String, String>, destination: Option<&str>) -> Result<Vec<String>, String> {
    let param = |key: &str| params.get(key).map(|v| v.trim()).filter(|v| !v.is_empty());
    let container = param("container").ok_or("No Xcode project or workspace is set")?;
    let scheme = param("scheme").ok_or("No scheme is set")?;
    let flag = if container.ends_with(".xcworkspace") { "-workspace" } else { "-project" };
    let mut args = vec![flag.to_owned(), container.to_owned(), "-scheme".to_owned(), scheme.to_owned()];
    if let Some(configuration) = param("configuration") {
        args.extend(["-configuration".to_owned(), configuration.to_owned()]);
    }
    if let Some(destination) = destination {
        args.extend(["-destination".to_owned(), destination.to_owned()]);
    }
    Ok(args)
}

/// The application targets' build settings in `xcodebuild -showBuildSettings -json` output.
fn app_settings(settings: &str) -> Result<Vec<serde_json::Value>, String> {
    let json: serde_json::Value =
        serde_json::from_str(settings).map_err(|e| format!("Unreadable build settings: {e}"))?;
    let targets = json.as_array().cloned().unwrap_or_default();
    Ok(targets
        .into_iter()
        .map(|mut t| t["buildSettings"].take())
        .filter(|b| b["PRODUCT_TYPE"] == "com.apple.product-type.application")
        .collect())
}

/// Whether the scheme's first application runs on the Mac, from its `SUPPORTED_PLATFORMS` in
/// build settings read without a destination: it supports macOS but not the iOS Simulator, or
/// both and `simulator` is [`MAC`].
pub fn runs_on_mac(settings: &str, simulator: &str) -> Result<bool, String> {
    let apps = app_settings(settings)?;
    let app = apps.first().ok_or("The scheme builds no application")?;
    let platforms: Vec<&str> = app["SUPPORTED_PLATFORMS"].as_str().unwrap_or_default().split_whitespace().collect();
    Ok(platforms.contains(&"macosx") && (simulator.trim() == MAC || !platforms.contains(&"iphonesimulator")))
}

/// The executable inside the built macOS `.app`: `TARGET_BUILD_DIR/EXECUTABLE_PATH`.
pub fn mac_executable(settings: &str) -> Result<PathBuf, String> {
    let apps = app_settings(settings)?;
    let app = apps.iter().find(|b| b["PLATFORM_NAME"] == "macosx").ok_or("The scheme builds no macOS application")?;
    let get =
        |key: &str| app[key].as_str().filter(|v| !v.is_empty()).ok_or(format!("The build settings have no {key}"));
    Ok(Path::new(get("TARGET_BUILD_DIR")?).join(get("EXECUTABLE_PATH")?))
}

/// The built `.app` and its bundle id, from `xcodebuild -showBuildSettings -json`: the
/// scheme's first application target for the iOS Simulator, or with `device` for an iPhone or
/// iPad, which runs only an app signed with a development team.
pub fn built_app(settings: &str, device: bool) -> Result<(PathBuf, String), String> {
    let apps = app_settings(settings)?;
    let (platform, target) =
        if device { ("iphoneos", "an iOS device") } else { ("iphonesimulator", "the iOS Simulator") };
    let Some(app) = apps.iter().find(|b| b["PLATFORM_NAME"] == platform) else {
        return Err(match apps.first().and_then(|b| b["PLATFORM_NAME"].as_str()) {
            Some(platform) => format!("The scheme builds an app for {platform}, not {target}"),
            None => "The scheme builds no application".to_owned(),
        });
    };
    let get =
        |key: &str| app[key].as_str().filter(|v| !v.is_empty()).ok_or(format!("The build settings have no {key}"));
    if device && app["CODE_SIGNING_ALLOWED"] == "NO" {
        return Err(format!(
            "{} is built unsigned (CODE_SIGNING_ALLOWED = NO), and an iOS device runs only signed apps",
            get("WRAPPER_NAME")?
        ));
    }
    if device && app["CODE_SIGN_STYLE"] == "Automatic" && get("DEVELOPMENT_TEAM").is_err() {
        return Err(format!(
            "Signing {} for a device needs a development team: choose one under Signing & Capabilities in Xcode",
            get("WRAPPER_NAME")?
        ));
    }
    Ok((Path::new(get("TARGET_BUILD_DIR")?).join(get("WRAPPER_NAME")?), get("PRODUCT_BUNDLE_IDENTIFIER")?.to_owned()))
}

/// The environment variable `xcodebuild` runs with, and its value. A project in the JSON5 format
/// (`project.xcproj`, Tuist's `projectFormat: .xcproj`) gets new GUIDs for a target's package
/// product build files in every process, from Swift's per-process hash seed. The build
/// description depends on them, so each `xcodebuild` created it again: 10 s or more of a
/// large workspace's build with nothing to do. A fixed seed lets it reuse the last one, as
/// Xcode's long-lived build service does.
pub const XCODEBUILD_ENV: (&str, &str) = ("SWIFT_DETERMINISTIC_HASHING", "1");

/// Adds [`XCODEBUILD_ENV`] to the environment of a configuration that runs `xcodebuild`.
pub fn set_xcodebuild_env(env: &mut BTreeMap<String, String>) {
    env.insert(XCODEBUILD_ENV.0.to_owned(), XCODEBUILD_ENV.1.to_owned());
}

/// `xcodebuild` with [`XCODEBUILD_ENV`] in a script; the app it launches doesn't get it.
fn xcodebuild() -> String {
    format!("{}={} xcodebuild", XCODEBUILD_ENV.0, XCODEBUILD_ENV.1)
}

/// Quotes `s` as one `sh` word.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The shell of the scripts that `wait` for the app. macOS's `/bin/sh` is bash 3.2, whose `wait`
/// sleeps on when a signal lands just before it blocks: the trap ran only once the app ended, and a
/// Stop did nothing. dash checks for pending signals and starts waiting in one step
/// (`sigsuspend`); macOS ships it.
const SCRIPT_SHELL: &str = if cfg!(target_os = "macos") { "/bin/dash" } else { "/bin/sh" };

/// Script line before a Stop's SIGTERM: a child forked at that very moment still has the shell's
/// signal handler until it runs its program, and would drop the signal.
const SETTLE: &str = "sleep 0.1\n";

/// `env` and the variables of `env` that dash drops from its environment (names like
/// `com.example.mode`, which a scheme can set), to put before a launch command.
fn launch_env(env: &BTreeMap<String, String>) -> String {
    let dropped = |k: &str| !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    let vars: String =
        env.iter().filter(|(k, _)| dropped(k)).map(|(k, v)| sh_quote(&format!("{k}={v}")) + " ").collect();
    if vars.is_empty() { vars } else { format!("env {vars}") }
}

/// The script a run executes: build, boot the simulator and show it (Xcode 27 replaced the
/// Simulator app with DeviceHub), install, then launch with the app's output on the console.
/// The app's arguments follow the script as `$@`. `simctl` passes SIGTERM on to the app but not
/// the SIGINT a Stop sends, so the script turns that into a SIGTERM. The trap ends the script itself
/// and is set before the launch, so that no Stop falls between the two. A SIGTERM the app never acts
/// on (a debugger held it) would leave `simctl` waiting for it forever, and the simulator would
/// keep the next launch or test waiting too: after 3 s the app is terminated through the
/// simulator (in the background: that waits too while a debugger holds the app), and after 5 s
/// `simctl` is killed. With `wait_for_debugger` the
/// app stays suspended until a debugger attaches; the script prints `<bundle id>: <pid>` for it
/// (simctl prints that line too, but holds it back until it exits when its output is a pipe).
/// `simctl` exits 0 however the app ended, so the run's exit status comes from the simulator's
/// log, watched from the start so that it is connected by the launch ([`watch_exits`],
/// [`report_exit`]).
pub fn launch_script(
    build_args: &[String],
    udid: &str,
    app: &Path,
    bundle_id: &str,
    wait_for_debugger: bool,
    env: &BTreeMap<String, String>,
) -> String {
    let build: Vec<String> = build_args.iter().map(|a| sh_quote(a)).collect();
    let (udid, app, bundle_id) = (sh_quote(udid), sh_quote(&app.to_string_lossy()), sh_quote(bundle_id));
    format!(
        "{watch}\
         set -e\n\
         {} {} build\n\
         xcrun simctl bootstatus {udid} -b >/dev/null\n\
         open -a Simulator 2>/dev/null || open -a DeviceHub 2>/dev/null || true\n\
         xcrun simctl install {udid} {app}\n\
         set +e\n\
         kill -0 $watcher 2>/dev/null || watch\n\
         tries=0\n\
         while [ ! -s \"$exits\" ] && [ $tries -lt 10 ]; do sleep 0.2; tries=$((tries + 1)); done\n\
         touch \"$launched\"; tracked=$(grep -cF \"Now tracking process: [app<\"{bundle_id}\"(\" \"$exits\")\n\
         status=\n\
         stop() {{\n\
         s=$?; [ -n \"$status\" ] || status=$s\n\
         trap : INT TERM\n\
         launch=$!\n\
         [ \"$launch\" != \"$watcher\" ] || exit 130\n\
         {SETTLE}\
         kill -TERM $launch 2>/dev/null\n\
         tries=0\n\
         while kill -0 $launch 2>/dev/null; do\n\
         tries=$((tries + 1))\n\
         if [ $tries -eq 15 ]; then xcrun simctl terminate {udid} {bundle_id} >/dev/null 2>&1 & fi\n\
         if [ $tries -ge 25 ]; then kill -KILL $launch 2>/dev/null; fi\n\
         sleep 0.2\n\
         done\n\
         wait $launch 2>/dev/null; s=$?; [ $s -eq 127 ] || status=$s\n\
         exit $status\n\
         }}\n\
         trap stop INT TERM\n\
         {env}xcrun simctl launch --console-pty --terminate-running-process{wait} {udid} {bundle_id} \"$@\" &\n\
         launch=$!\n\
         {announce}\
         wait $launch; status=$?\n\
         {report}\
         exit $status\n",
        xcodebuild(),
        build.join(" "),
        env = launch_env(env),
        watch = watch_exits(&udid),
        report = report_exit(&bundle_id),
        wait = if wait_for_debugger { " --wait-for-debugger" } else { "" },
        announce = if wait_for_debugger { announce_suspended(&udid, &bundle_id) } else { String::new() },
    )
}

/// Script lines that start, before the build, a `log stream` of the simulator's `runningboardd`
/// (`udid` already quoted for `sh`): it logs each app it starts tracking (`Now tracking process:
/// [app<bundle id(…)>:pid]`) and each app's wait status when it ends (`[app<bundle id(…)>:pid]
/// termination reported by launchd (domain, code, status)`). `watch` starts it again before the
/// launch when it ended (the simulator was not booted yet); the launch waits at most 2 s for it
/// to connect (print its header). It is killed however the script ends, a Stop's SIGINT during
/// the build included (a background job ignores SIGINT, and dash runs no `EXIT` trap when a
/// signal ends it).
fn watch_exits(udid: &str) -> String {
    format!(
        "watcher= exits= launched=\n\
         unwatch() {{ kill ${{watcher:-$!}} 2>/dev/null || true; rm -f \"$exits\" \"$launched\"; }}\n\
         trap unwatch EXIT\n\
         trap '{SETTLE}unwatch; trap - INT; kill -INT $$' INT\n\
         trap '{SETTLE}unwatch; trap - TERM; kill -TERM $$' TERM\n\
         exits=$(mktemp); launched=$(mktemp)\n\
         watch() {{ watcher=; xcrun simctl spawn {udid} log stream --style compact --predicate 'process == \"runningboardd\" AND (eventMessage CONTAINS \"termination reported by launchd\" OR eventMessage BEGINSWITH \"Now tracking process\")' >\"$exits\" 2>/dev/null & watcher=$!; }}\n\
         watch\n"
    )
}

/// Script lines that run after a successful `simctl launch` without a Stop: the app is the first copy
/// of `bundle_id` (quoted for `sh`) the simulator started tracking after the launch began
/// (`$tracked` copies before it); they wait up to 5 s total for it and its wait status.
/// A signal ends the run with `128 + signal` and
/// says so on stderr: `App terminated (SIGKILL)` for a kill (from the app switcher, say), else
/// `App crashed (SIGTRAP)` followed, once the simulator wrote it (at most 10 s), by a link to
/// the crash report for that pid.
fn report_exit(bundle_id: &str) -> String {
    format!(
        "if [ \"$status\" -eq 0 ]; then\n\
         tries=0\n\
         while [ \"$(grep -cF \"Now tracking process: [app<\"{bundle_id}\"(\" \"$exits\")\" -le \"$tracked\" ] && [ $tries -lt 25 ]; do sleep 0.2; tries=$((tries + 1)); done\n\
         pid=$(grep -F \"Now tracking process: [app<\"{bundle_id}\"(\" \"$exits\" | sed -n \"$((tracked + 1))p\" | sed -n 's/.*>:\\([0-9][0-9]*\\)].*/\\1/p')\n\
         while [ -n \"$pid\" ] && ! grep -qF \">:$pid] termination reported by launchd\" \"$exits\" && [ $tries -lt 25 ]; do sleep 0.2; tries=$((tries + 1)); done\n\
         w=\n\
         [ -z \"$pid\" ] || w=$(grep -F \">:$pid] termination reported by launchd\" \"$exits\" | tail -n 1 | sed -n 's/.*, \\([0-9][0-9]*\\))$/\\1/p')\n\
         if [ -n \"$w\" ] && [ $((w & 127)) -ne 0 ]; then\n\
         sig=$((w & 127)); status=$((128 + sig))\n\
         case $sig in\n\
         1|2|9|15) echo \"App terminated (SIG$(kill -l $sig))\" >&2 ;;\n\
         *) echo \"App crashed (SIG$(kill -l $sig))\" >&2\n\
         tries=0; report=\n\
         while [ -z \"$report\" ] && [ $tries -lt 50 ]; do\n\
         report=$(find \"$HOME/Library/Logs/DiagnosticReports\" -name '*.ips' -newer \"$launched\" -exec grep -lE \"\\\"pid\\\" *: *$pid[^0-9]\" {{}} + 2>/dev/null | head -n 1)\n\
         [ -n \"$report\" ] || {{ sleep 0.2; tries=$((tries + 1)); }}\n\
         done\n\
         if [ -n \"$report\" ]; then echo \"Crash report: $report:1\" >&2\n\
         else echo 'No crash report yet: the simulator writes it to ~/Library/Logs/DiagnosticReports later' >&2; fi ;;\n\
         esac\n\
         elif [ -n \"$w\" ]; then status=$((w >> 8 & 255))\n\
         fi\n\
         fi\n"
    )
}

/// Script lines that wait for the app to show up suspended (`ps` state `T`) under its installed
/// bundle, then print `<bundle id>: <pid>` (both already quoted for `sh`).
fn announce_suspended(udid: &str, bundle_id: &str) -> String {
    format!(
        "app_dir=$(xcrun simctl get_app_container {udid} {bundle_id} app)/\n\
         while kill -0 $launch 2>/dev/null; do\n\
         pid=$(ps -axo pid=,stat=,command= | awk -v dir=\"$app_dir\" '$2 ~ /^T/ && index($0, dir) {{ print $1; exit }}')\n\
         if [ -n \"$pid\" ]; then echo {bundle_id}\": $pid\"; break; fi\n\
         sleep 0.2\n\
         done\n"
    )
}

/// The script a run on a physical device executes: build with the project's signing (letting
/// Xcode register the device and fetch profiles, as its own Run does), install, then launch with
/// the app's output on the console. The app's arguments follow the script as `$@`. A Stop's
/// SIGINT becomes a SIGTERM to `devicectl` (a background job ignores SIGINT), which passes it on
/// to the app. When `devicectl` itself fails to launch the app
/// (its JSON outcome is not `success`) and no Stop was asked for, a hint about a locked device
/// follows its error.
pub fn device_launch_script(
    build_args: &[String],
    udid: &str,
    name: &str,
    app: &Path,
    bundle_id: &str,
    env: &BTreeMap<String, String>,
) -> String {
    let build: Vec<String> = build_args.iter().map(|a| sh_quote(a)).collect();
    let (udid, app, bundle_id) = (sh_quote(udid), sh_quote(&app.to_string_lossy()), sh_quote(bundle_id));
    let hint = sh_quote(&format!("Could not launch the app on {name}. If it is locked, unlock it and run again."));
    format!(
        "trap 'trap - INT; kill -INT $$' INT\n\
         set -e\n\
         {} {} -allowProvisioningUpdates build\n\
         xcrun devicectl device install app --device {udid} {app}\n\
         set +e\n\
         result=$(mktemp)\n\
         status=\n\
         stop() {{\n\
         s=$?; [ -n \"$status\" ] || status=$s\n\
         trap : INT TERM\n\
         launch=$!\n\
         if [ -n \"$launch\" ]; then\n\
         {SETTLE}\
         kill -TERM $launch 2>/dev/null\n\
         while kill -0 $launch 2>/dev/null; do wait $launch; status=$?; done\n\
         wait $launch 2>/dev/null; s=$?; [ $s -eq 127 ] || status=$s\n\
         else status=130; fi\n\
         rm -f \"$result\"\n\
         exit $status\n\
         }}\n\
         trap stop INT TERM\n\
         {env}xcrun devicectl device process launch --console --terminate-existing --json-output \"$result\" --device {udid} {bundle_id} -- \"$@\" &\n\
         wait $!; status=$?\n\
         if ! grep -q '\"outcome\" *: *\"success\"' \"$result\" 2>/dev/null; then printf '%s\\n' {hint} >&2; fi\n\
         rm -f \"$result\"\n\
         exit $status\n",
        xcodebuild(),
        build.join(" "),
        env = launch_env(env),
    )
}

/// Why a run cannot start on `device`, a physical one [`crate::simulator::devices`] listed.
fn device_unready(device: &crate::simulator::IosSimulator) -> Option<String> {
    let name = &device.name;
    match device.state.as_str() {
        crate::simulator::UNAVAILABLE => Some(format!(
            "{name} is not connected. Connect it with a cable or to this Mac's network, unlock it, and run again."
        )),
        crate::simulator::DEVELOPER_MODE_OFF => Some(format!(
            "Developer Mode is off on {name}. Turn it on in Settings > Privacy & Security > Developer Mode, restart the device, and run again."
        )),
        _ => None,
    }
}

/// The script a macOS run executes: build, then become the app's executable, so its output
/// reaches the console and a Stop's SIGINT reaches the app. Its arguments follow as `$@`.
pub fn mac_launch_script(build_args: &[String], executable: &Path) -> String {
    let build: Vec<String> = build_args.iter().map(|a| sh_quote(a)).collect();
    format!(
        "set -e\n{} {} build\nexec {} \"$@\"\n",
        xcodebuild(),
        build.join(" "),
        sh_quote(&executable.to_string_lossy())
    )
}

/// The `-destination` of a run of `params` on a Mac.
pub const MAC_DESTINATION: &str = "platform=macOS";

/// Runs `program` in `dir` and returns its stdout; a failure carries its stderr.
pub(crate) fn output(
    dir: &Path,
    program: &'static str,
    args: &[String],
    cancel: Option<&CancellationToken>,
) -> IdeResult<String> {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args).current_dir(dir);
    let (success, stdout, stderr) = if let Some(cancel) = cancel {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let out = CliTool::new(program, Decoding::Utf8Lossy).run(cmd, Duration::from_secs(60 * 60), Some(cancel))?;
        (out.success, out.stdout, out.stderr)
    } else {
        let out = ide_core::process::prepare(&mut cmd)
            .output()
            .map_err(|e| IdeError::unavailable(format!("Cannot run {program}: {e}")))?;
        (
            out.status.success(),
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
        )
    };
    if !success {
        return Err(IdeError::invalid(format!("{program} {} failed:\n{}", args.join(" "), stderr.trim())));
    }
    Ok(stdout)
}

/// Reports a step of [`prepare`] to the run's console while no process is running yet.
pub type Progress<'a> = &'a dyn Fn(&str);

/// Build settings read by [`build_settings`], by working directory and `xcodebuild` arguments,
/// with the [`project_stamp`] they were read at.
type SettingsCache = HashMap<(PathBuf, Vec<String>), (u64, String)>;
static SETTINGS: LazyLock<Mutex<SettingsCache>> = LazyLock::new(Default::default);

/// `read()` (the settings for `key`), or what it returned before while the project's `stamp` is
/// unchanged. Failures are not kept.
fn cached_settings(
    key: (PathBuf, Vec<String>),
    stamp: u64,
    read: impl FnOnce() -> IdeResult<String>,
) -> IdeResult<String> {
    if let Some((at, settings)) = SETTINGS.lock().unwrap_or_else(|e| e.into_inner()).get(&key)
        && *at == stamp
    {
        return Ok(settings.clone());
    }
    let settings = read()?;
    SETTINGS.lock().unwrap_or_else(|e| e.into_inner()).insert(key, (stamp, settings.clone()));
    Ok(settings)
}

/// A hash of the paths and modification times of the files in `dir` that decide build settings:
/// `project.pbxproj`, `contents.xcworkspacedata`, `*.xcscheme`, `*.xcconfig` and
/// `Package.resolved`, four levels deep, outside `Tuist` and the folders discovery skips
/// ([`ide_core::project_roots::is_skipped_dir`]). A change there (Tuist or XcodeGen regenerating
/// the project, an edited xcconfig) reads the settings again.
/// An xcconfig deeper than that, or an `#include` from outside `dir`, is missed until the IDE restarts.
pub fn project_stamp(dir: &Path) -> u64 {
    use std::hash::{Hash, Hasher};
    fn walk(dir: &Path, depth: u32, hasher: &mut std::collections::hash_map::DefaultHasher) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                if depth > 1 && name != "Tuist" && !ide_core::project_roots::is_skipped_dir(&name) {
                    walk(&entry.path(), depth - 1, hasher);
                }
            } else if name == "project.pbxproj"
                || name == "contents.xcworkspacedata"
                || name == "Package.resolved"
                || name.ends_with(".xcscheme")
                || name.ends_with(".xcconfig")
            {
                entry.path().hash(hasher);
                meta.modified().ok().hash(hasher);
            }
        }
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    // `App.xcodeproj/xcshareddata/xcschemes/App.xcscheme` is four levels below `dir`.
    walk(dir, 4, &mut hasher);
    hasher.finish()
}

/// `xcodebuild -showBuildSettings -json` of `params` for `destination`, read once while the
/// project's files are unchanged ([`project_stamp`]): a large workspace takes 10 s or more for it.
fn build_settings(
    dir: &Path,
    params: &BTreeMap<String, String>,
    destination: Option<&str>,
    progress: Progress,
    cancel: Option<&CancellationToken>,
) -> IdeResult<String> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    let args = [
        build_args(params, destination).map_err(IdeError::invalid)?,
        vec!["-showBuildSettings".into(), "-json".into()],
    ]
    .concat();
    cached_settings((dir.to_path_buf(), args.clone()), project_stamp(dir), || {
        let scheme = params.get("scheme").map_or("", |s| s.trim());
        progress(&format!("Reading the build settings of scheme {scheme}…"));
        let started = std::time::Instant::now();
        let settings = output(dir, "xcodebuild", &args, cancel)?;
        progress(&format!("Read the build settings in {:.1} s", started.elapsed().as_secs_f64()));
        Ok(settings)
    })
}

/// Where a run of `params` builds and the build settings for it: [`MAC_DESTINATION`] when the
/// scheme's app runs on the Mac ([`runs_on_mac`]), else `id=<udid>` of the configured simulator
/// or device, or the default simulator. A Clean Build Folder of the configuration uses the same
/// destination. The settings are read once for the simulator or device, which also tells whether
/// the app runs on the Mac instead; only a Mac app, or a scheme without that destination, reads
/// them again.
fn run_target(
    dir: &Path,
    params: &BTreeMap<String, String>,
    progress: Progress,
    cancel: Option<&CancellationToken>,
) -> IdeResult<(String, String)> {
    let simulator = params.get(SIMULATOR_PARAM).map_or("", String::as_str);
    let configured = Some(simulator.trim()).filter(|s| !s.is_empty() && *s != MAC).map(str::to_owned);
    let default = || {
        if cancel.is_some() {
            let args = ["simctl", "list", "devices", "available", "-j"].map(String::from);
            output(dir, "xcrun", &args, cancel).ok().and_then(|out| pick_simulator(&out))
        } else {
            default_simulator(dir)
        }
    };
    let udid = configured.or_else(|| (simulator.trim() != MAC).then(default).flatten());
    if let Some(udid) = &udid {
        let device = format!("id={udid}");
        if let Ok(settings) = build_settings(dir, params, Some(&device), progress, cancel)
            && !runs_on_mac(&settings, simulator).map_err(IdeError::invalid)?
        {
            return Ok((device, settings));
        }
    }
    if runs_on_mac(&build_settings(dir, params, None, progress, cancel)?, simulator).map_err(IdeError::invalid)? {
        return Ok((MAC_DESTINATION.to_owned(), build_settings(dir, params, Some(MAC_DESTINATION), progress, cancel)?));
    }
    let udid = udid.or_else(default);
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    let udid = udid.ok_or_else(|| IdeError::unavailable("No iOS simulator is available"))?;
    let device = format!("id={udid}");
    Ok((device.clone(), build_settings(dir, params, Some(&device), progress, cancel)?))
}

/// The params of the configuration Run discovery lists first in `root` (its first scheme, built
/// through the root workspace): what Run builds unless another configuration is picked.
pub fn first_run_params(root: &Path) -> Option<BTreeMap<String, String>> {
    let mut out = Vec::new();
    crate::detect::xcode::detect(root, &mut out);
    out.into_iter().next().map(|c| c.extras.params)
}

/// Where a run of `params` builds ([`run_target`]).
pub fn destination(dir: &Path, params: &BTreeMap<String, String>) -> IdeResult<String> {
    Ok(run_target(dir, params, &|_| {}, None)?.0)
}

pub(crate) fn index_destination(
    dir: &Path,
    params: &BTreeMap<String, String>,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    Ok(run_target(dir, params, &|_| {}, Some(cancel))?.0)
}

/// Turns a `kind = "xcode"` configuration into the process that builds, installs and launches
/// its scheme on the simulator, or on the physical device whose UDID [`SIMULATOR_PARAM`] holds. `dir` is the run's working directory; it builds in Xcode's
/// DerivedData location ([`build_args`]). The configuration's environment reaches a simulator app as `SIMCTL_CHILD_*`.
/// A macOS app ([`runs_on_mac`]) is built for `platform=macOS` and run directly, with no simulator.
/// The steps that take a while before the process starts go to `progress`.
pub fn prepare(dir: &Path, config: &mut crate::RunConfig, progress: Progress) -> IdeResult<()> {
    if !cfg!(target_os = "macos") {
        return Err(IdeError::unavailable("Xcode schemes run on macOS only"));
    }
    let params = &config.extras.params;
    // A physical device that can't take the app says so before the build settings are read.
    let configured = params.get(SIMULATOR_PARAM).map(|s| s.trim()).filter(|s| !s.is_empty() && *s != MAC);
    let devices = crate::simulator::devices(dir);
    if let Some(reason) = configured.and_then(|u| devices.iter().find(|d| d.udid == u)).and_then(device_unready) {
        return Err(IdeError::unavailable(reason));
    }
    let (destination, settings) = run_target(dir, params, progress, None)?;
    if destination == MAC_DESTINATION {
        let args = build_args(params, Some(MAC_DESTINATION)).map_err(IdeError::invalid)?;
        let executable = mac_executable(&settings).map_err(IdeError::invalid)?;
        let app_args = crate::import::split_args(params.get("arguments").map_or("", String::as_str));
        config.command = "/bin/sh".into();
        config.args = ["-c".to_owned(), mac_launch_script(&args, &executable), "xcode-run".to_owned()]
            .into_iter()
            .chain(app_args)
            .collect();
        let name = executable.file_name().map_or_else(|| executable.to_string_lossy(), |n| n.to_string_lossy());
        config.extras.display = Some(command_line(&args, "", &format!("launch {name}")));
        // Foundation buffers a GUI app's stdout when it is not a terminal; Xcode sets this too.
        config.env.entry("NSUnbufferedIO".to_owned()).or_insert_with(|| "YES".to_owned());
        return Ok(());
    }
    let udid = destination.trim_start_matches("id=").to_owned();
    let device = devices.into_iter().find(|d| d.udid == udid);
    let args = build_args(params, Some(&destination)).map_err(IdeError::invalid)?;
    let (app, bundle_id) = built_app(&settings, device.is_some()).map_err(IdeError::invalid)?;
    let app_args = crate::import::split_args(params.get("arguments").map_or("", String::as_str));
    let wait = params.get(WAIT_FOR_DEBUGGER_PARAM).is_some_and(|v| !v.trim().is_empty());
    if let Some(device) = device {
        if wait {
            return Err(IdeError::unavailable("Debugging an app on a physical device is not supported yet"));
        }
        let env = std::mem::take(&mut config.env);
        config.env = env.into_iter().map(|(k, v)| (format!("DEVICECTL_CHILD_{k}"), v)).collect();
        config.command = SCRIPT_SHELL.into();
        config.args = [
            "-c".to_owned(),
            device_launch_script(&args, &udid, &device.name, &app, &bundle_id, &config.env),
            "xcode-run".to_owned(),
        ]
        .into_iter()
        .chain(app_args)
        .collect();
        let then = format!("install & launch {bundle_id} on {}", device.name);
        config.extras.display = Some(command_line(&args, " -allowProvisioningUpdates", &then));
        return Ok(());
    }
    config.env = std::mem::take(&mut config.env).into_iter().map(|(k, v)| (format!("SIMCTL_CHILD_{k}"), v)).collect();
    config.command = SCRIPT_SHELL.into();
    config.args =
        ["-c".to_owned(), launch_script(&args, &udid, &app, &bundle_id, wait, &config.env), "xcode-run".to_owned()]
            .into_iter()
            .chain(app_args)
            .collect();
    let simulators = output(dir, "xcrun", &["simctl", "list", "devices", "available", "-j"].map(String::from), None)
        .and_then(|json| crate::simulator::parse_list(&json))
        .unwrap_or_default();
    let name = simulators.into_iter().find(|d| d.udid == udid).map_or(udid, |d| d.name);
    config.extras.display = Some(command_line(&args, "", &format!("install & launch {bundle_id} on {name}")));
    Ok(())
}

/// The command line an Xcode run's console shows in place of its generated script: the
/// `xcodebuild` build it starts with (`flags` after the build arguments), then `then`, what
/// happens to the built app.
fn command_line(build_args: &[String], flags: &str, then: &str) -> String {
    let quote = |a: &String| if a.contains(char::is_whitespace) { sh_quote(a) } else { a.clone() };
    let build: Vec<String> = build_args.iter().map(quote).collect();
    format!("xcodebuild {}{flags} build → {then}", build.join(" "))
}

/// Error lines of a failed build shown on the console; the rest stay in the build log.
const MAX_CONSOLE_ERRORS: usize = 100;

/// Splits a `kind = "xcode"` run's output the way Xcode does: everything `xcodebuild` prints up
/// to its `** BUILD SUCCEEDED **` / `** BUILD FAILED **` line goes to the build log, the rest is
/// the app's console. A failed build puts its error lines (or, without any, the log's last lines)
/// on the console. The app's console loses `simctl`'s `<bundle id>: <pid>` lines, except the
/// first one while a debugger waits for it ([`WAIT_FOR_DEBUGGER_PARAM`]), and the Objective-C
/// runtime's `Class … is implemented in both` warnings.
pub struct RunOutputSplit {
    building: bool,
    wait_for_debugger: bool,
    announced: bool,
    log_path: String,
    /// Unfinished lines of stdout and stderr: a build line, or the start of an app line that
    /// may still turn out to be noise.
    partial: [String; 2],
    /// The app line being written on stdout / stderr was already passed on.
    passing: [bool; 2],
    errors: Vec<String>,
    tail: std::collections::VecDeque<String>,
    /// The build failed: what `xcodebuild` prints after its result line (the failed commands)
    /// goes to both, and the console names the log at the end.
    failed: bool,
    /// The process has printed something: a system line starting a new line after that is
    /// its exit (`Process finished with exit code …`), the one place [`Self::finish`] runs.
    printed: bool,
}

/// What a chunk of a run's output became: text for the build log and chunks for the console.
#[derive(Debug, Default, PartialEq)]
pub struct SplitOutput {
    pub log: String,
    pub console: Vec<crate::OutputChunk>,
}

impl RunOutputSplit {
    /// `log_path` is where the caller writes [`SplitOutput::log`]; the console links it (a
    /// `:1` makes the console's file links take it).
    pub fn new(log_path: &Path, wait_for_debugger: bool) -> Self {
        RunOutputSplit {
            building: true,
            wait_for_debugger,
            announced: false,
            log_path: log_path.to_string_lossy().into_owned(),
            partial: Default::default(),
            passing: [false; 2],
            errors: Vec::new(),
            tail: Default::default(),
            failed: false,
            printed: false,
        }
    }

    pub fn feed(&mut self, chunk: crate::OutputChunk) -> SplitOutput {
        let mut out = SplitOutput::default();
        let (i, text) = match chunk {
            crate::OutputChunk::Stdout { text } => (0, text),
            crate::OutputChunk::Stderr { text } => (1, text),
            crate::OutputChunk::System { text } => {
                // Other system lines (a note, a stop command) can come while it still builds.
                if self.printed && text.starts_with('\n') {
                    out = self.finish();
                }
                out.console.push(crate::OutputChunk::System { text });
                return out;
            }
        };
        self.printed = true;
        let mut rest = text.as_str();
        while self.building && !rest.is_empty() {
            let end = rest.find('\n').map_or(rest.len(), |e| e + 1);
            self.partial[i].push_str(&rest[..end]);
            rest = &rest[end..];
            if self.partial[i].ends_with('\n') {
                let line = std::mem::take(&mut self.partial[i]);
                self.build_line(line, &mut out);
            }
        }
        if self.failed {
            out.log.push_str(rest);
        }
        for piece in rest.split_inclusive('\n') {
            self.app_text(i, piece, &mut out.console);
        }
        out
    }

    /// Whether the output is still the build's.
    pub fn building(&self) -> bool {
        self.building
    }

    /// The end of the run, called by [`Self::feed`] on the process's exit line: a build that never finished (`xcodebuild` failed before its result
    /// line) shows its errors, an unfinished app line is passed on.
    fn finish(&mut self) -> SplitOutput {
        let mut out = SplitOutput::default();
        if self.building {
            for i in 0..2 {
                let line = std::mem::take(&mut self.partial[i]);
                if !line.is_empty() {
                    self.build_line(line + "\n", &mut out);
                }
            }
            if self.building {
                self.build_finished(Built::Failed, None, &mut out);
            }
        }
        for i in 0..2 {
            let text = std::mem::take(&mut self.partial[i]);
            if self.failed {
                out.log.push_str(&text);
            }
            if !text.is_empty() && !self.noise(text.trim_end()) {
                out.console.push(chunk(i, text));
            }
        }
        if std::mem::take(&mut self.failed) {
            out.console.push(self.log_line());
        }
        out
    }

    fn log_line(&self) -> crate::OutputChunk {
        crate::OutputChunk::Stdout { text: format!("Build log: {}:1\n", self.log_path) }
    }

    fn build_line(&mut self, line: String, out: &mut SplitOutput) {
        let trimmed = line.trim_end();
        let result = match trimmed {
            "** BUILD SUCCEEDED **" => Some(Built::Succeeded),
            "** BUILD FAILED **" => Some(Built::Failed),
            "** BUILD INTERRUPTED **" => Some(Built::Stopped),
            _ => None,
        };
        if trimmed.contains(": error:") || trimmed.starts_with("error:") {
            self.errors.push(line.clone());
        }
        if self.tail.len() == 20 {
            self.tail.pop_front();
        }
        self.tail.push_back(line.clone());
        out.log.push_str(&line);
        if let Some(built) = result {
            self.build_finished(built, Some(line), out);
        }
    }

    fn build_finished(&mut self, built: Built, result: Option<String>, out: &mut SplitOutput) {
        self.building = false;
        // A half line of the other stream belongs to the build.
        for partial in &mut self.partial {
            out.log.push_str(&std::mem::take(partial));
        }
        if built != Built::Failed {
            let text = if built == Built::Succeeded { "Build succeeded\n" } else { "Build stopped\n" };
            out.console.push(crate::OutputChunk::System { text: text.into() });
        } else {
            out.console.push(crate::OutputChunk::System { text: "Build failed\n".into() });
            let lines: Vec<String> =
                if self.errors.is_empty() { self.tail.drain(..).collect() } else { std::mem::take(&mut self.errors) };
            let more = lines.len().saturating_sub(MAX_CONSOLE_ERRORS);
            let mut text: String = lines.into_iter().take(MAX_CONSOLE_ERRORS).collect();
            if more > 0 {
                text.push_str(&format!("… {more} more errors in the build log\n"));
            }
            text.extend(result);
            if !text.is_empty() {
                out.console.push(crate::OutputChunk::Stderr { text });
            }
            self.failed = true;
            return;
        }
        out.console.push(self.log_line());
    }

    fn app_text(&mut self, i: usize, piece: &str, console: &mut Vec<crate::OutputChunk>) {
        let ends = piece.ends_with('\n');
        if self.passing[i] {
            self.passing[i] = !ends;
            console.push(chunk(i, piece.to_owned()));
            return;
        }
        self.partial[i].push_str(piece);
        let line = &self.partial[i];
        if ends {
            let line = std::mem::take(&mut self.partial[i]);
            if !self.noise(line.trim_end()) {
                console.push(chunk(i, line));
            }
        } else if !may_be_noise(line) {
            self.passing[i] = true;
            console.push(chunk(i, std::mem::take(&mut self.partial[i])));
        }
    }

    /// Whether the app console leaves out `line`.
    fn noise(&mut self, line: &str) -> bool {
        if line.starts_with("objc[") && line.contains(" is implemented in both ") {
            return true;
        }
        if !is_launch_announce(line) {
            return false;
        }
        let keep = self.wait_for_debugger && !self.announced;
        self.announced = true;
        !keep
    }
}

/// How `xcodebuild` ended, from its result line.
#[derive(Clone, Copy, PartialEq)]
enum Built {
    Succeeded,
    Failed,
    /// A Stop interrupted it.
    Stopped,
}

fn chunk(i: usize, text: String) -> crate::OutputChunk {
    if i == 0 { crate::OutputChunk::Stdout { text } } else { crate::OutputChunk::Stderr { text } }
}

/// `simctl launch`'s `<bundle id>: <pid>`.
fn is_launch_announce(line: &str) -> bool {
    let Some((id, pid)) = line.split_once(": ") else { return false };
    id.contains('.')
        && id.split('.').all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        && !pid.is_empty()
        && pid.chars().all(|c| c.is_ascii_digit())
}

/// Whether the unfinished `line` could still become a line [`RunOutputSplit::noise`] drops, so
/// it waits for the rest.
fn may_be_noise(line: &str) -> bool {
    if line.starts_with("objc[") || "objc[".starts_with(line) {
        return true;
    }
    let (id, pid) = line.split_once(':').unwrap_or((line, ""));
    let pid = pid.strip_prefix(' ').unwrap_or(pid);
    id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
        && (pid.is_empty() || pid.chars().all(|c| c.is_ascii_digit()))
        && (!line.contains(':') || line.ends_with(':') || line.contains(": "))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn out(text: &str) -> crate::OutputChunk {
        crate::OutputChunk::Stdout { text: text.into() }
    }

    fn err(text: &str) -> crate::OutputChunk {
        crate::OutputChunk::Stderr { text: text.into() }
    }

    fn system(text: &str) -> crate::OutputChunk {
        crate::OutputChunk::System { text: text.into() }
    }

    /// Feeds `chunks` and the end of the run, returning the build log and the console.
    fn split(wait: bool, chunks: Vec<crate::OutputChunk>) -> (String, Vec<crate::OutputChunk>) {
        let mut split = RunOutputSplit::new(Path::new("/c/App.log"), wait);
        let (mut log, mut console) = (String::new(), Vec::new());
        let mut parts: Vec<SplitOutput> = chunks.into_iter().map(|c| split.feed(c)).collect();
        parts.push(split.finish());
        for part in parts {
            log.push_str(&part.log);
            console.extend(part.console);
        }
        (log, console)
    }

    #[test]
    fn a_successful_build_stays_in_the_log_and_the_app_console_loses_simctl_noise() {
        let (log, console) = split(
            false,
            vec![
                system("Reading the build settings of scheme App…\n"),
                out("Command line invocation:\n    xcodebuild -scheme App build\n"),
                err("--- xcodebuild: WARNING: Using the first of multiple matching destinations\n"),
                out("CompileSwift normal arm64 /p/App.swift\n** BUILD SUCC"),
                out("EEDED **\n\nhello from the app\n"),
                err("objc[123]: Class A is implemented in both /x and /y. One of the two will be used.\n"),
                out("com.example.App: 4242\nhalf a li"),
                out("ne\nno newline"),
            ],
        );
        assert_eq!(
            log,
            "Command line invocation:\n    xcodebuild -scheme App build\n\
             --- xcodebuild: WARNING: Using the first of multiple matching destinations\n\
             CompileSwift normal arm64 /p/App.swift\n** BUILD SUCCEEDED **\n"
        );
        assert_eq!(
            console,
            [
                system("Reading the build settings of scheme App…\n"),
                system("Build succeeded\n"),
                out("Build log: /c/App.log:1\n"),
                out("\n"),
                out("hello from the app\n"),
                out("half a li"),
                out("ne\n"),
                out("no newline"),
            ]
        );
    }

    #[test]
    fn a_failed_build_shows_its_errors() {
        let (log, console) = split(
            false,
            vec![
                out("CompileSwift normal arm64 /p/App.swift\n"),
                err("/p/App.swift:3:5: error: cannot find 'x' in scope\n"),
                out("/p/App.swift:9:1: warning: unused\n** BUILD FAILED **\n"),
                err("\nThe following build commands failed:\n\tSwiftCompile App.swift\n"),
            ],
        );
        assert!(
            log.ends_with("** BUILD FAILED **\n\nThe following build commands failed:\n\tSwiftCompile App.swift\n"),
            "{log}"
        );
        assert_eq!(
            console,
            [
                system("Build failed\n"),
                err("/p/App.swift:3:5: error: cannot find 'x' in scope\n** BUILD FAILED **\n"),
                err("\n"),
                err("The following build commands failed:\n"),
                err("\tSwiftCompile App.swift\n"),
                out("Build log: /c/App.log:1\n"),
            ]
        );
    }

    #[test]
    fn a_build_that_stops_before_its_result_shows_its_last_lines() {
        let (_, console) = split(false, vec![out("User defaults from command line:\n"), err("Killed: 9")]);
        assert_eq!(
            console,
            [
                system("Build failed\n"),
                err("User defaults from command line:\nKilled: 9\n"),
                out("Build log: /c/App.log:1\n"),
            ]
        );
        let (_, console) =
            split(false, vec![err("xcodebuild: error: The project does not contain a scheme named \"X\".\n")]);
        assert_eq!(console[1], err("xcodebuild: error: The project does not contain a scheme named \"X\".\n"));
    }

    #[test]
    fn only_the_exit_line_ends_the_build() {
        let (log, console) = split(
            false,
            vec![
                system("/bin/sh -c …\n"),
                out("CompileSwift App.swift\n"),
                system("kill-app.sh\n"),
                err("Ld App\n** BUILD SUCCEEDED **\nhi\n"),
                system("\nProcess finished with exit code 0\n"),
            ],
        );
        assert_eq!(log, "CompileSwift App.swift\nLd App\n** BUILD SUCCEEDED **\n");
        assert_eq!(
            console,
            [
                system("/bin/sh -c …\n"),
                system("kill-app.sh\n"),
                system("Build succeeded\n"),
                out("Build log: /c/App.log:1\n"),
                err("hi\n"),
                system("\nProcess finished with exit code 0\n"),
            ]
        );
        // The exit line of a build that never got to its result line shows the build's end before it.
        let (_, console) =
            split(false, vec![err("xcodebuild: error: no scheme\n"), system("\nProcess finished with exit code 65\n")]);
        assert_eq!(console.first(), Some(&system("Build failed\n")));
        assert_eq!(console.last(), Some(&system("\nProcess finished with exit code 65\n")));
    }

    #[test]
    fn a_stopped_build_says_so() {
        let (_, console) = split(false, vec![out("CompileSwift\n"), err("** BUILD INTERRUPTED **\n")]);
        assert_eq!(console, [system("Build stopped\n"), out("Build log: /c/App.log:1\n")]);
    }

    #[test]
    fn a_debugger_keeps_the_first_launch_line() {
        let (_, console) = split(
            true,
            vec![out("** BUILD SUCCEEDED **\n"), out("com.example.App: 42\nhi\n"), out("com.example.App: 42\n")],
        );
        assert_eq!(&console[2..], [out("com.example.App: 42\n"), out("hi\n")]);
    }

    #[test]
    fn recognizes_launch_lines() {
        assert!(is_launch_announce("com.example.My-App: 123"));
        assert!(!is_launch_announce("Result: 123"));
        assert!(!is_launch_announce("com.example.App: 12 apples"));
        assert!(may_be_noise("com.exam") && may_be_noise("com.example.App: 1") && may_be_noise("obj"));
        assert!(!may_be_noise("Enter a name: ") && !may_be_noise("x:1"));
    }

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
        prepare_test(&mut config, dir.path(), dir.path()).unwrap();
        assert_eq!(config.args[..3], ["test", "-destination", "id=X"]);
        // The build description is reused across runs of a JSON5 (`project.xcproj`) project.
        assert_eq!(config.env.get("SWIFT_DETERMINISTIC_HASHING").map(String::as_str), Some("1"));
        assert_eq!(config.args[3], "-resultBundlePath");
        assert!(config.args[4].contains("xcode_test_A-") && config.args[4].ends_with(".xcresult"));
        assert_eq!(config.args.len(), 5);
        assert!(!old.exists() && other.exists());

        config.extras.params.insert(RESULT_BUNDLE_PARAM.into(), "/cov/r.xcresult".into());
        prepare_test(&mut config, dir.path(), dir.path()).unwrap();
        assert_eq!(config.args[3..], ["-resultBundlePath", "/cov/r.xcresult"]);
    }

    #[test]
    fn build_settings_are_read_again_only_when_the_project_changes() {
        let key = |n: &str| (PathBuf::from("/settings-cache-test"), vec![n.to_owned()]);
        let reads = std::cell::Cell::new(0);
        let read = || {
            reads.set(reads.get() + 1);
            Ok(format!("settings {}", reads.get()))
        };
        assert_eq!(cached_settings(key("a"), 1, read).unwrap(), "settings 1");
        assert_eq!(cached_settings(key("a"), 1, read).unwrap(), "settings 1");
        assert_eq!(reads.get(), 1);
        // Other arguments (scheme, destination) are read on their own.
        assert_eq!(cached_settings(key("b"), 1, read).unwrap(), "settings 2");
        // The project changed.
        assert_eq!(cached_settings(key("a"), 2, read).unwrap(), "settings 3");
        // A failed read is not kept.
        assert!(cached_settings(key("c"), 1, || Err(IdeError::invalid("no"))).is_err());
        assert_eq!(cached_settings(key("c"), 1, read).unwrap(), "settings 4");
    }

    #[test]
    fn the_project_stamp_follows_the_files_that_decide_build_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let schemes = root.join("App.xcodeproj/xcshareddata/xcschemes");
        fs::create_dir_all(&schemes).unwrap();
        fs::write(root.join("App.xcodeproj/project.pbxproj"), "a").unwrap();
        let first = project_stamp(root);
        assert_eq!(project_stamp(root), first);
        // Sources and dependencies don't count.
        fs::create_dir_all(root.join("Sources")).unwrap();
        fs::write(root.join("Sources/App.swift"), "let a = 1").unwrap();
        fs::create_dir_all(root.join("SourcePackages/checkouts/Lib/Lib.xcodeproj")).unwrap();
        fs::write(root.join("SourcePackages/checkouts/Lib/Lib.xcodeproj/project.pbxproj"), "x").unwrap();
        fs::create_dir_all(root.join(".build")).unwrap();
        fs::write(root.join(".build/Base.xcconfig"), "x").unwrap();
        assert_eq!(project_stamp(root), first);
        // A new shared scheme, an xcconfig, and a regenerated project do.
        fs::write(schemes.join("App.xcscheme"), "<Scheme/>").unwrap();
        let with_scheme = project_stamp(root);
        assert_ne!(with_scheme, first);
        fs::create_dir_all(root.join("Configs")).unwrap();
        fs::write(root.join("Configs/Debug.xcconfig"), "A = 1").unwrap();
        let with_config = project_stamp(root);
        assert_ne!(with_config, with_scheme);
        let pbxproj = fs::File::options().write(true).open(root.join("App.xcodeproj/project.pbxproj")).unwrap();
        pbxproj.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5)).unwrap();
        assert_ne!(project_stamp(root), with_config);
    }

    #[test]
    fn a_root_without_xcode_projects_has_no_schemes() {
        assert!(schemes(&fixtures().join("App.xcodeproj")).is_empty());
        assert!(schemes(Path::new("/nonexistent")).is_empty());
    }

    #[test]
    fn the_console_shows_the_build_and_what_happens_to_the_app_instead_of_the_script() {
        let params = BTreeMap::from([
            ("container".to_owned(), "My App.xcodeproj".to_owned()),
            ("scheme".to_owned(), "App".to_owned()),
            ("configuration".to_owned(), "Debug".to_owned()),
        ]);
        let simulator = build_args(&params, Some("id=SIM-1")).unwrap();
        assert_eq!(
            command_line(&simulator, "", "install & launch com.example.App on iPhone 17"),
            "xcodebuild -project 'My App.xcodeproj' -scheme App -configuration Debug -destination id=SIM-1 build \
             → install & launch com.example.App on iPhone 17"
        );
        let device = build_args(&params, Some("id=DEV-1")).unwrap();
        assert_eq!(
            command_line(&device, " -allowProvisioningUpdates", "install & launch com.example.App on Ann's iPhone"),
            "xcodebuild -project 'My App.xcodeproj' -scheme App -configuration Debug -destination id=DEV-1 \
             -allowProvisioningUpdates build → install & launch com.example.App on Ann's iPhone"
        );
        let mac = build_args(&params, Some(MAC_DESTINATION)).unwrap();
        assert_eq!(
            command_line(&mac, "", "launch App"),
            "xcodebuild -project 'My App.xcodeproj' -scheme App -configuration Debug -destination platform=macOS build \
             → launch App"
        );
    }

    #[test]
    fn build_args_name_the_container_scheme_configuration_and_simulator() {
        let mut params: BTreeMap<String, String> =
            [("container", "App.xcworkspace"), ("scheme", "App"), ("configuration", "Staging")]
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
                .into();
        assert_eq!(
            build_args(&params, Some("id=U1")).unwrap(),
            ["-workspace", "App.xcworkspace", "-scheme", "App", "-configuration", "Staging", "-destination", "id=U1"]
        );
        params.insert("container".into(), "App.xcodeproj".into());
        params.remove("configuration");
        assert_eq!(
            build_args(&params, Some("id=U1")).unwrap()[..5],
            ["-project", "App.xcodeproj", "-scheme", "App", "-destination"]
        );
        params.remove("scheme");
        assert_eq!(build_args(&params, Some("id=U1")).unwrap_err(), "No scheme is set");
    }

    #[test]
    fn built_app_is_the_schemes_simulator_application() {
        let settings = |platform: &str| {
            format!(
                r#"[
                {{"target": "AppTests", "buildSettings": {{"PRODUCT_TYPE": "com.apple.product-type.bundle.unit-test", "PLATFORM_NAME": "{platform}"}}}},
                {{"target": "App", "buildSettings": {{"PRODUCT_TYPE": "com.apple.product-type.application", "PLATFORM_NAME": "{platform}",
                  "TARGET_BUILD_DIR": "/dd/Build/Products/Debug-iphonesimulator", "WRAPPER_NAME": "App.app",
                  "PRODUCT_BUNDLE_IDENTIFIER": "dev.example.App"}}}}
            ]"#
            )
        };
        assert_eq!(
            built_app(&settings("iphonesimulator"), false).unwrap(),
            (PathBuf::from("/dd/Build/Products/Debug-iphonesimulator/App.app"), "dev.example.App".to_owned())
        );
        assert_eq!(
            built_app(&settings("macosx"), false).unwrap_err(),
            "The scheme builds an app for macosx, not the iOS Simulator"
        );
        assert_eq!(built_app("[]", false).unwrap_err(), "The scheme builds no application");
        assert_eq!(
            built_app(&settings("iphonesimulator"), true).unwrap_err(),
            "The scheme builds an app for iphonesimulator, not an iOS device"
        );
    }

    #[test]
    fn a_device_app_must_be_signed_with_a_team() {
        let settings = |signing: &str| {
            format!(
                r#"[{{"target": "App", "buildSettings": {{"PRODUCT_TYPE": "com.apple.product-type.application",
                  "PLATFORM_NAME": "iphoneos", "TARGET_BUILD_DIR": "/dd/Debug-iphoneos", "WRAPPER_NAME": "App.app",
                  "PRODUCT_BUNDLE_IDENTIFIER": "dev.example.App", {signing}}}}}]"#
            )
        };
        let signed = settings(r#""CODE_SIGN_STYLE": "Automatic", "DEVELOPMENT_TEAM": "ABCDE12345""#);
        assert_eq!(
            built_app(&signed, true).unwrap(),
            (PathBuf::from("/dd/Debug-iphoneos/App.app"), "dev.example.App".to_owned())
        );
        let manual = settings(r#""CODE_SIGN_STYLE": "Manual", "DEVELOPMENT_TEAM": """#);
        assert!(built_app(&manual, true).is_ok(), "manual signing names its profile; xcodebuild checks it");
        assert_eq!(
            built_app(&settings(r#""CODE_SIGN_STYLE": "Automatic", "DEVELOPMENT_TEAM": """#), true).unwrap_err(),
            "Signing App.app for a device needs a development team: choose one under Signing & Capabilities in Xcode"
        );
        assert_eq!(
            built_app(&settings(r#""CODE_SIGNING_ALLOWED": "NO""#), true).unwrap_err(),
            "App.app is built unsigned (CODE_SIGNING_ALLOWED = NO), and an iOS device runs only signed apps"
        );
    }

    #[test]
    fn an_unready_device_says_what_to_do() {
        let device = |state: &str| crate::simulator::IosSimulator {
            udid: "U".into(),
            name: "Test iPhone".into(),
            runtime: "iOS 27.3".into(),
            state: state.into(),
            physical: true,
        };
        assert_eq!(device_unready(&device(crate::simulator::AVAILABLE)), None);
        assert!(
            device_unready(&device(crate::simulator::UNAVAILABLE))
                .unwrap()
                .starts_with("Test iPhone is not connected.")
        );
        assert!(
            device_unready(&device(crate::simulator::DEVELOPER_MODE_OFF))
                .unwrap()
                .starts_with("Developer Mode is off on Test iPhone.")
        );
    }

    #[test]
    fn a_mac_only_app_or_a_multiplatform_one_pinned_to_the_mac_runs_on_the_mac() {
        let settings = |platforms: &str| {
            format!(
                r#"[{{"target": "Kit", "buildSettings": {{"PRODUCT_TYPE": "com.apple.product-type.framework", "SUPPORTED_PLATFORMS": "macosx"}}}},
                    {{"target": "App", "buildSettings": {{"PRODUCT_TYPE": "com.apple.product-type.application", "SUPPORTED_PLATFORMS": "{platforms}"}}}}]"#
            )
        };
        assert!(runs_on_mac(&settings("macosx"), "").unwrap());
        assert!(runs_on_mac(&settings("macosx"), "SOME-UDID").unwrap());
        assert!(!runs_on_mac(&settings("iphoneos iphonesimulator"), "").unwrap());
        assert!(!runs_on_mac(&settings("iphoneos iphonesimulator"), MAC).unwrap());
        assert!(!runs_on_mac(&settings("iphoneos iphonesimulator macosx"), "SOME-UDID").unwrap());
        assert!(runs_on_mac(&settings("iphoneos iphonesimulator macosx"), " macos ").unwrap());
        assert_eq!(runs_on_mac("[]", "").unwrap_err(), "The scheme builds no application");

        let mac = r#"[{"target": "App", "buildSettings": {"PRODUCT_TYPE": "com.apple.product-type.application",
            "PLATFORM_NAME": "macosx", "TARGET_BUILD_DIR": "/dd/Build/Products/Debug", "EXECUTABLE_PATH": "My App.app/Contents/MacOS/My App"}}]"#;
        assert_eq!(
            mac_executable(mac).unwrap(),
            PathBuf::from("/dd/Build/Products/Debug/My App.app/Contents/MacOS/My App")
        );
        assert_eq!(mac_executable(&settings("macosx")).unwrap_err(), "The scheme builds no macOS application");
        let params: BTreeMap<String, String> =
            [("container", "App.xcodeproj"), ("scheme", "App")].map(|(k, v)| (k.to_owned(), v.to_owned())).into();
        assert_eq!(
            build_args(&params, Some("platform=macOS")).unwrap(),
            ["-project", "App.xcodeproj", "-scheme", "App", "-destination", "platform=macOS"]
        );
        assert!(!build_args(&params, None).unwrap().iter().any(|a| a == "-destination"));
    }

    /// The script builds, then runs the executable in its place: the stub app logs its arguments
    /// and environment and exits on the SIGINT a Stop sends.
    #[cfg(unix)]
    #[test]
    fn mac_launch_script_builds_then_runs_the_executable_until_stopped() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let stub = |path: &Path, then: &str| {
            let body = format!(
                "#!/bin/sh\nprintf '%s' \"${{0##*/}}\" >> \"$LOG\"; printf ' [%s]' \"$@\" >> \"$LOG\"; echo >> \"$LOG\"\n{then}"
            );
            fs::write(path, body).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        stub(&dir.path().join("xcodebuild"), "echo \"hashing=$SWIFT_DETERMINISTIC_HASHING\" >> \"$LOG\"\n");
        let exe = dir.path().join("My App");
        stub(
            &exe,
            "echo \"GREETING=$GREETING hashing=$SWIFT_DETERMINISTIC_HASHING\" >> \"$LOG\"\ntrap 'echo stopped >> \"$LOG\"; exit 0' INT\nwhile :; do sleep 0.05; done\n",
        );
        let build = ["-scheme".to_owned(), "It's".to_owned(), "-destination".to_owned(), "platform=macOS".to_owned()];
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", &mac_launch_script(&build, &exe), "xcode-run", "--greeting", "hi there"])
            .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
            .env("LOG", &log)
            .env("GREETING", "hello")
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !fs::read_to_string(&log).unwrap_or_default().contains("GREETING") && std::time::Instant::now() < deadline
        {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
        unsafe { libc::kill(child.id() as i32, libc::SIGINT) };
        assert!(child.wait().unwrap().success());
        assert_eq!(
            fs::read_to_string(&log).unwrap(),
            "xcodebuild [-scheme] [It's] [-destination] [platform=macOS] [build]\n\
             hashing=1\n\
             My App [--greeting] [hi there]\n\
             GREETING=hello hashing=\n\
             stopped\n"
        );
    }

    /// A Stop that lands just as the build succeeds (here the stub `xcodebuild` ignores the group's
    /// SIGINT and exits 0) ends the run instead of launching the app.
    #[cfg(unix)]
    #[test]
    fn a_stop_as_the_build_ends_launches_nothing() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::process::{CommandExt, ExitStatusExt};
        let dir = tempfile::tempdir().unwrap();
        let launched = dir.path().join("launched");
        let stub = |tool: &str, body: &str| {
            let path = dir.path().join(tool);
            fs::write(&path, format!("#!{SCRIPT_SHELL}\n{body}")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        stub("xcodebuild", "trap '' INT; kill -INT 0\n");
        stub("open", "");
        stub("xcrun", "case \"$*\" in *' launch '*) touch \"$LAUNCHED\" ;; esac\n");
        let app = Path::new("/dd/A.app");
        let none = BTreeMap::new();
        for script in [
            device_launch_script(&[], "D1", "Test iPhone", app, "dev.example.App", &none),
            launch_script(&[], "U1", app, "dev.example.App", false, &none),
        ] {
            let status = std::process::Command::new(SCRIPT_SHELL)
                .args(["-c", &script, "xcode-run"])
                .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
                .env("LAUNCHED", &launched)
                .process_group(0)
                .status()
                .unwrap();
            assert_eq!(status.signal(), Some(libc::SIGINT), "{script}");
            assert!(!launched.exists(), "{script}");
        }
    }

    /// Runs the script against stub `xcodebuild`, `xcrun` and `open` that log their arguments; the
    /// stub `simctl launch` runs until it gets SIGTERM, which a Stop's SIGINT must turn into.
    #[cfg(unix)]
    #[test]
    fn launch_script_builds_installs_launches_and_stops_the_app() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let stub = |tool: &str, then: &str| {
            let path = dir.path().join(tool);
            let body = format!(
                "#!{SCRIPT_SHELL}\nprintf '{tool}' >> \"$LOG\"; printf ' [%s]' \"$@\" >> \"$LOG\"; echo >> \"$LOG\"\n{then}"
            );
            fs::write(&path, body).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        stub("xcodebuild", "echo \"hashing=$SWIFT_DETERMINISTIC_HASHING\" >> \"$LOG\"\n");
        stub("open", "");
        stub(
            "xcrun",
            "[ \"$2\" = launch ] || exit 0\ntrap 'echo terminated >> \"$LOG\"; exit 0' TERM\nwhile :; do sleep 0.05; done\n",
        );
        // The log stream runs alongside the other calls: it logs its arguments to its own file.
        let xcrun = dir.path().join("xcrun");
        let body = fs::read_to_string(&xcrun).unwrap().replacen(
            '\n',
            "\n[ \"$2\" != spawn ] || { printf ' [%s]' \"$@\" > \"$LOG.spawn\"; echo 'Filtering the log data'; \
             while :; do sleep 0.05; done; }\n",
            1,
        );
        fs::write(&xcrun, body).unwrap();
        let build = ["-project".to_owned(), "My App.xcodeproj".to_owned(), "-scheme".to_owned(), "It's".to_owned()];
        // dash drops a variable whose name has a dot, so the launch gets it from `env`.
        let env = ["SIMCTL_CHILD_com.example.mode", "SIMCTL_CHILD_GREETING"].map(|k| (k.to_owned(), "it's".to_owned()));
        let script =
            launch_script(&build, "U1", Path::new("/dd/My App.app"), "dev.example.App", false, &BTreeMap::from(env));
        assert!(script.contains("\nenv 'SIMCTL_CHILD_com.example.mode=it'\\''s' xcrun simctl launch "), "{script}");
        let mut child = std::process::Command::new(SCRIPT_SHELL)
            .args(["-c", &script, "xcode-run", "--greeting", "hi there"])
            .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
            .env("LOG", &log)
            .spawn()
            .unwrap();
        let launched = || fs::read_to_string(&log).unwrap_or_default().contains("[launch]");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !launched() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
        unsafe { libc::kill(child.id() as i32, libc::SIGINT) };
        assert!(child.wait().unwrap().success());
        assert_eq!(
            fs::read_to_string(&log).unwrap(),
            "xcodebuild [-project] [My App.xcodeproj] [-scheme] [It's] [build]\n\
             hashing=1\n\
             xcrun [simctl] [bootstatus] [U1] [-b]\n\
             open [-a] [Simulator]\n\
             xcrun [simctl] [install] [U1] [/dd/My App.app]\n\
             xcrun [simctl] [launch] [--console-pty] [--terminate-running-process] [U1] [dev.example.App] [--greeting] [hi there]\n\
             terminated\n"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("log.spawn")).unwrap(),
            " [simctl] [spawn] [U1] [log] [stream] [--style] [compact] [--predicate] \
             [process == \"runningboardd\" AND (eventMessage CONTAINS \"termination reported by launchd\" \
             OR eventMessage BEGINSWITH \"Now tracking process\")]"
        );
    }

    /// A Stop whose SIGTERM `simctl launch` never acts on (the app was held by a debugger) still
    /// ends the run: the app is terminated through the simulator and `simctl` is killed.
    #[cfg(unix)]
    #[test]
    fn a_stop_ends_a_launch_that_ignores_sigterm() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::process::CommandExt;
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let stub = |tool: &str, then: &str| {
            let path = dir.path().join(tool);
            // SIGTERM is ignored before the log says the launch began, which the Stop below waits for.
            let body = format!(
                "#!{SCRIPT_SHELL}\ntrap '' TERM\nprintf '{tool}' >> \"$LOG\"; printf ' [%s]' \"$@\" >> \"$LOG\"; echo >> \"$LOG\"\n{then}"
            );
            fs::write(&path, body).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        stub("xcodebuild", "");
        stub("open", "");
        stub("xcrun", "[ \"$2\" = launch ] || exit 0\nwhile :; do sleep 0.05; done\n");
        let script = launch_script(&[], "U1", Path::new("/dd/A.app"), "dev.example.App", false, &BTreeMap::new());
        let mut child = std::process::Command::new(SCRIPT_SHELL)
            .args(["-c", &script, "xcode-run"])
            .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
            .env("LOG", &log)
            .process_group(0)
            .spawn()
            .unwrap();
        let launched = || fs::read_to_string(&log).unwrap_or_default().contains("[launch]");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !launched() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
        let stopped = std::time::Instant::now();
        unsafe { libc::kill(child.id() as i32, libc::SIGINT) };
        // The script counts polls, not time: terminate on the 15th 0.2 s poll, SIGKILL from the 25th.
        // On a loaded runner each poll's `sleep` takes longer: the 5 s design took 8.0 s on macOS CI.
        // A Stop that never escalates runs into the later deadline instead.
        let budget = std::time::Duration::from_secs(20);
        let deadline = stopped + budget + std::time::Duration::from_secs(10);
        while child.try_wait().unwrap().is_none() {
            if std::time::Instant::now() >= deadline {
                // The stub `simctl` ignores SIGTERM: take its whole group down with the script.
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
                let _ = child.wait();
                panic!("the run never ended after Stop");
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(stopped.elapsed() < budget, "ended after {:?}", stopped.elapsed());
        assert!(fs::read_to_string(&log).unwrap().ends_with("xcrun [simctl] [terminate] [U1] [dev.example.App]\n"));
    }

    /// The device script builds, installs and launches through devicectl, turns a Stop's SIGINT
    /// into a SIGTERM to it, and adds the locked-device hint only when devicectl itself failed to launch.
    #[cfg(unix)]
    #[test]
    fn device_launch_script_installs_launches_and_explains_a_failed_launch() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let stub = |tool: &str, then: &str| {
            let path = dir.path().join(tool);
            let body = format!(
                "#!{SCRIPT_SHELL}\nprintf '{tool}' >> \"$LOG\"; printf ' [%s]' \"$@\" >> \"$LOG\"; echo >> \"$LOG\"\n{then}"
            );
            fs::write(&path, body).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        stub("xcodebuild", "");
        // `launch` writes its JSON result to the path after `--json-output` ($8), then either
        // fails at once or runs until a SIGINT reaches it.
        stub(
            "xcrun",
            "[ \"$4\" = launch ] || exit 0\n\
             printf '{\"info\" : {\"outcome\" : \"%s\"}}' \"$OUTCOME\" > \"$8\"\n\
             [ \"$OUTCOME\" = success ] || { echo 'ERROR: the device was not unlocked' >&2; exit 1; }\n\
             trap 'echo terminated >> \"$LOG\"; exit 0' TERM\n\
             while :; do sleep 0.05; done\n",
        );
        let build = ["-project".to_owned(), "App.xcodeproj".to_owned()];
        let script = device_launch_script(
            &build,
            "00008110-AAA",
            "Test iPhone",
            Path::new("/dd/My App.app"),
            "dev.example.App",
            &BTreeMap::new(),
        );
        let run = |outcome: &str| {
            let _ = fs::remove_file(&log);
            std::process::Command::new(SCRIPT_SHELL)
                .args(["-c", &script, "xcode-run", "--greeting", "hi there"])
                .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
                .env("LOG", &log)
                .env("OUTCOME", outcome)
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap()
        };

        let failed = run("failed").wait_with_output().unwrap();
        assert_eq!(failed.status.code(), Some(1));
        assert_eq!(
            String::from_utf8_lossy(&failed.stderr),
            "ERROR: the device was not unlocked\n\
             Could not launch the app on Test iPhone. If it is locked, unlock it and run again.\n"
        );

        let child = run("success");
        let launched = || fs::read_to_string(&log).unwrap_or_default().contains("[launch]");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !launched() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
        unsafe { libc::kill(child.id() as i32, libc::SIGINT) };
        let stopped = child.wait_with_output().unwrap();
        assert!(stopped.status.success());
        assert_eq!(String::from_utf8_lossy(&stopped.stderr), "");
        let log = fs::read_to_string(&log).unwrap();
        let json = log.split("[--json-output] [").nth(1).unwrap().split(']').next().unwrap().to_owned();
        assert_eq!(
            log,
            format!(
                "xcodebuild [-project] [App.xcodeproj] [-allowProvisioningUpdates] [build]\n\
                 xcrun [devicectl] [device] [install] [app] [--device] [00008110-AAA] [/dd/My App.app]\n\
                 xcrun [devicectl] [device] [process] [launch] [--console] [--terminate-existing] [--json-output] [{json}] \
                 [--device] [00008110-AAA] [dev.example.App] [--] [--greeting] [hi there]\n\
                 terminated\n"
            )
        );
        assert!(!Path::new(&json).exists(), "the launch result file is removed");
    }

    /// A debug launch passes `--wait-for-debugger` and prints the pid of the suspended app (not of
    /// a running copy, nor of a process outside its bundle) right away, while simctl keeps running.
    #[cfg(unix)]
    #[test]
    fn a_debug_launch_waits_for_the_debugger_and_prints_the_apps_pid() {
        use std::io::{BufRead, BufReader};
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let stub = |tool: &str, body: &str| {
            let path = dir.path().join(tool);
            fs::write(&path, format!("#!{SCRIPT_SHELL}\n{body}")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        stub("xcodebuild", "");
        stub("open", "");
        stub(
            "xcrun",
            "case \"$2\" in\n\
             get_app_container) echo /apps/A.app ;;\n\
             launch) echo \"$@\" > \"$LOG\"; trap 'exit 0' TERM; while :; do sleep 0.05; done ;;\n\
             esac\n",
        );
        stub("ps", "printf ' 41 S /apps/A.app/A\\n 42 Ts /apps/B.app/B\\n 43 Ts /apps/A.app/A\\n'\n");
        let script = launch_script(&[], "U1", Path::new("/dd/A.app"), "dev.example.App", true, &BTreeMap::new());
        let log = dir.path().join("log");
        let mut child = std::process::Command::new(SCRIPT_SHELL)
            .args(["-c", &script, "xcode-run"])
            .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
            .env("LOG", &log)
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        assert_eq!(line, "dev.example.App: 43\n");
        assert_eq!(
            fs::read_to_string(&log).unwrap(),
            "simctl launch --console-pty --terminate-running-process --wait-for-debugger U1 dev.example.App\n"
        );
        unsafe { libc::kill(child.id() as i32, libc::SIGINT) };
        assert!(child.wait().unwrap().success());
        assert!(
            !launch_script(&[], "U1", Path::new("/A.app"), "a.b", false, &BTreeMap::new())
                .contains("--wait-for-debugger")
        );
    }

    /// `simctl launch` exits 0 however the app ended: the run takes the app's wait status from the
    /// simulator's log instead. A crash says so and links the app's crash report, a kill is not
    /// called a crash, an exit code passes through, and without a logged status the run ends as
    /// `simctl` did.
    #[cfg(unix)]
    #[test]
    fn a_run_ends_with_how_the_app_ended() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let reports = dir.path().join("Library/Logs/DiagnosticReports");
        fs::create_dir_all(&reports).unwrap();
        let stub = |tool: &str, body: &str| {
            let path = dir.path().join(tool);
            fs::write(&path, format!("#!{SCRIPT_SHELL}\n{body}")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        stub("xcodebuild", "");
        stub("open", "");
        // `log stream` prints its header and an earlier copy of the app (pid 40); once the app
        // was launched, its start (pid 42), the end of the earlier copy (the install closed it)
        // and `$EXIT_LINE`. The crashed app's report (and one of another pid) show up in the
        // reports folder.
        stub(
            "xcrun",
            "case \"$2\" in\n\
             spawn) echo $$ > \"$HOME/watcher\"\n\
             printf 'Filtering the log data\\nNow tracking process: [app<dev.example.App((null))>:40]\\n'\n\
             while [ ! -f \"$HOME/launched\" ]; do sleep 0.05; done\n\
             printf 'Now tracking process: [app<dev.example.App((null))>:42]\\n'\n\
             printf '[app<dev.example.App((null))>:40] termination reported by launchd (2, 9, 9)\\n'\n\
             [ -z \"$EXIT_LINE\" ] || echo \"$EXIT_LINE\"\n\
             while :; do sleep 0.05; done ;;\n\
             launch) touch \"$HOME/launched\"; echo 'Fatal error: Index out of range' >&2\n\
             [ -z \"$REPORT\" ] || {\n\
             printf '{}\\n{\\n  \"pid\" : 4200,\\n}' > \"$HOME/Library/Logs/DiagnosticReports/Other.ips\"\n\
             printf '{}\\n{\\n  \"pid\" : 42,\\n}' > \"$HOME/Library/Logs/DiagnosticReports/$REPORT\"; }\n\
             exit \"$SIMCTL_STATUS\" ;;\n\
             esac\n",
        );
        let script = launch_script(&[], "U1", Path::new("/dd/A.app"), "dev.example.App", false, &BTreeMap::new());
        let run = |exit_line: &str, report: &str, simctl_status: i32| {
            let _ = fs::remove_file(dir.path().join("launched"));
            for entry in fs::read_dir(&reports).unwrap() {
                fs::remove_file(entry.unwrap().path()).unwrap();
            }
            let out = std::process::Command::new(SCRIPT_SHELL)
                .args(["-c", &script, "xcode-run"])
                .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
                .env("HOME", dir.path())
                .env("EXIT_LINE", exit_line)
                .env("REPORT", report)
                .env("SIMCTL_STATUS", simctl_status.to_string())
                .output()
                .unwrap();
            assert_ended(&dir.path().join("watcher"));
            (out.status.code(), String::from_utf8_lossy(&out.stderr).into_owned())
        };
        let ended =
            |status: u32| format!("[app<dev.example.App((null))>:42] termination reported by launchd (2, 5, {status})");

        let report = reports.join("A-2026-12-02-160707.ips");
        assert_eq!(
            run(&ended(5), "A-2026-12-02-160707.ips", 0),
            (
                Some(133),
                format!(
                    "Fatal error: Index out of range\nApp crashed (SIGTRAP)\nCrash report: {}:1\n",
                    report.display()
                )
            )
        );
        assert_eq!(
            run(&ended(9), "", 0).1,
            "Fatal error: Index out of range\nApp terminated (SIGKILL)\n",
            "a kill is no crash and has no report to wait for"
        );
        assert_eq!(run(&ended(9), "", 0).0, Some(137));
        assert_eq!(run(&ended(3 << 8), "", 0), (Some(3), "Fatal error: Index out of range\n".to_owned()));
        assert_eq!(run(&ended(0), "", 0), (Some(0), "Fatal error: Index out of range\n".to_owned()));
        assert_eq!(run(&ended(0), "", 42), (Some(42), "Fatal error: Index out of range\n".to_owned()));
        assert_eq!(run("", "", 0), (Some(0), "Fatal error: Index out of range\n".to_owned()));
    }

    /// Waits up to 2 s for the process whose pid `file` holds to be gone.
    #[cfg(unix)]
    fn assert_ended(file: &Path) {
        let pid: i32 = fs::read_to_string(file).unwrap().trim().parse().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while unsafe { libc::kill(pid, 0) } == 0 {
            assert!(std::time::Instant::now() < deadline, "the log stream {pid} outlived the run");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    /// The log stream starts before the build and ends with the run however it ends: a failed
    /// build, or a Stop (SIGINT to the run's process group, which a background job ignores)
    /// during the build. The run still ends as the build did.
    #[cfg(unix)]
    #[test]
    fn the_log_stream_ends_with_a_failed_or_stopped_build() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::process::{CommandExt, ExitStatusExt};
        let dir = tempfile::tempdir().unwrap();
        let stub = |tool: &str, body: &str| {
            let path = dir.path().join(tool);
            fs::write(&path, format!("#!{SCRIPT_SHELL}\n{body}")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        stub("xcrun", "[ \"$2\" = spawn ] || exit 0\necho $$ > \"$HOME/watcher\"\nwhile :; do sleep 0.05; done\n");
        stub(
            "xcodebuild",
            "while [ ! -f \"$HOME/watcher\" ]; do sleep 0.02; done\ntouch \"$HOME/building\"\n[ -z \"$FAIL\" ] || exit 65\nwhile :; do sleep 0.05; done\n",
        );
        let script = launch_script(&[], "U1", Path::new("/dd/A.app"), "dev.example.App", false, &BTreeMap::new());
        let run = |fail: &str| {
            let _ = fs::remove_file(dir.path().join("building"));
            let _ = fs::remove_file(dir.path().join("watcher"));
            std::process::Command::new(SCRIPT_SHELL)
                .args(["-c", &script, "xcode-run"])
                .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
                .env("HOME", dir.path())
                .env("FAIL", fail)
                .process_group(0)
                .spawn()
                .unwrap()
        };

        assert_eq!(run("1").wait().unwrap().code(), Some(65));
        assert_ended(&dir.path().join("watcher"));

        let mut child = run("");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !dir.path().join("building").exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        unsafe { libc::kill(-(child.id() as i32), libc::SIGINT) };
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGINT));
        assert_ended(&dir.path().join("watcher"));
    }
}
