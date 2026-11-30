//! iOS Simulators, through `xcrun simctl` (macOS only): the devices an Xcode project can run on.
//!
//! Flutter projects get theirs from `flutter daemon` (`ide-flutter`), so only native Xcode
//! projects use this.

use ide_core::process::prepare;
use ide_core::{IdeError, IdeResult};
use serde::Serialize;
use serde_json::Value;
use specta::Type;
use std::path::Path;
use std::process::Command;

/// One simulator `simctl list devices available` reports.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct IosSimulator {
    pub udid: String,
    pub name: String,
    /// The runtime, as Xcode shows it: `iOS 27.0`.
    pub runtime: String,
    /// `Booted`, `Shutdown`, `Booting`, `Shutting Down`.
    pub state: String,
}

/// An Xcode project or workspace directly in `root`, outside a Flutter project (whose
/// `ios/Runner.xcodeproj` sits one level down and whose devices come from Flutter).
pub fn is_xcode_project(root: &Path) -> bool {
    if root.join("pubspec.yaml").is_file() {
        return false;
    }
    let Ok(entries) = std::fs::read_dir(root) else { return false };
    entries.flatten().any(|e| {
        let name = e.file_name();
        let name = name.to_string_lossy();
        name.ends_with(".xcodeproj") || name.ends_with(".xcworkspace")
    })
}

/// `com.apple.CoreSimulator.SimRuntime.iOS-27-0` → its version parts, for iOS runtimes only.
fn ios_version(runtime: &str) -> Option<Vec<u32>> {
    let version = runtime.rsplit('.').next()?.strip_prefix("iOS-")?;
    version.split('-').map(|p| p.parse().ok()).collect()
}

/// The iOS simulators in `simctl list devices available --json` output: booted first, then
/// newest runtime, then by name.
pub fn parse_list(json: &str) -> IdeResult<Vec<IosSimulator>> {
    let value: Value = serde_json::from_str(json).map_err(|e| IdeError::internal(format!("simctl list: {e}")))?;
    let mut devices: Vec<(Vec<u32>, IosSimulator)> = Vec::new();
    for (runtime, list) in value.get("devices").and_then(Value::as_object).into_iter().flatten() {
        let Some(version) = ios_version(runtime) else { continue };
        let label = format!("iOS {}", version.iter().map(u32::to_string).collect::<Vec<_>>().join("."));
        for d in list.as_array().into_iter().flatten() {
            let text = |key| d.get(key).and_then(Value::as_str).map(str::to_owned);
            let (Some(udid), Some(name), Some(state)) = (text("udid"), text("name"), text("state")) else { continue };
            devices.push((version.clone(), IosSimulator { udid, name, runtime: label.clone(), state }));
        }
    }
    devices.sort_by(|(va, a), (vb, b)| {
        (a.state != "Booted")
            .cmp(&(b.state != "Booted"))
            .then_with(|| vb.cmp(va))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.udid.cmp(&b.udid))
    });
    Ok(devices.into_iter().map(|(_, d)| d).collect())
}

/// `dir`, inside a project, picks the project's Xcode (`DEVELOPER_DIR`).
fn run_in(dir: Option<&Path>, program: &str, args: &[&str]) -> IdeResult<String> {
    let mut cmd = Command::new(program);
    if let Some(dir) = dir {
        cmd.current_dir(dir);
    }
    prepare(&mut cmd).args(args);
    let out = cmd.output().map_err(|e| IdeError::unavailable(format!("could not run {program}: {e}")))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    Err(IdeError::unavailable(format!("{program} {} failed: {}", args.join(" "), stderr.trim())))
}

/// The available iOS simulators, sorted as [`parse_list`] does.
/// The available iOS simulators of the Xcode the project at `root` uses.
pub fn list(root: &Path) -> IdeResult<Vec<IosSimulator>> {
    parse_list(&run_in(Some(root), "xcrun", &["simctl", "list", "devices", "available", "--json"])?)
}

/// Boots a simulator; returns once `simctl` has it booted.
pub fn boot(udid: &str) -> IdeResult<()> {
    run_in(None, "xcrun", &["simctl", "boot", udid]).map(drop)
}

pub fn shutdown(udid: &str) -> IdeResult<()> {
    run_in(None, "xcrun", &["simctl", "shutdown", udid]).map(drop)
}

/// Brings Simulator.app to the front, which shows the booted simulators.
pub fn open_app() -> IdeResult<()> {
    run_in(None, "open", &["-a", "Simulator"]).map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = r#"{"devices": {
        "com.apple.CoreSimulator.SimRuntime.iOS-26-4": [
            {"udid": "A1", "name": "iPhone 17", "state": "Shutdown", "isAvailable": true}
        ],
        "com.apple.CoreSimulator.SimRuntime.watchOS-12-0": [
            {"udid": "W1", "name": "Apple Watch", "state": "Booted", "isAvailable": true}
        ],
        "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
            {"udid": "B2", "name": "iPhone Air", "state": "Shutdown"},
            {"udid": "B1", "name": "iPad Pro", "state": "Shutdown"},
            {"udid": "B3", "name": "iPhone 18", "state": "Booted"},
            {"name": "no udid", "state": "Shutdown"}
        ],
        "com.apple.CoreSimulator.SimRuntime.iOS-26-10": [
            {"udid": "C1", "name": "iPhone 17", "state": "Booted"}
        ]
    }}"#;

    #[test]
    fn lists_ios_simulators_booted_then_newest_then_by_name() {
        let devices = parse_list(LIST).unwrap();
        let order: Vec<_> = devices.iter().map(|d| (d.udid.as_str(), d.runtime.as_str())).collect();
        assert_eq!(
            order,
            [("B3", "iOS 27.0"), ("C1", "iOS 26.10"), ("B1", "iOS 27.0"), ("B2", "iOS 27.0"), ("A1", "iOS 26.4")]
        );
        assert_eq!(devices[0].name, "iPhone 18");
        assert_eq!(devices[0].state, "Booted");
    }

    #[test]
    fn rejects_output_that_is_not_json() {
        assert!(parse_list("xcrun: error").is_err());
        assert_eq!(parse_list("{}").unwrap(), []);
    }

    #[test]
    fn finds_xcode_projects_at_the_root_only() {
        let dir = std::env::temp_dir().join(format!("ide-run-simulator-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("App.xcodeproj")).unwrap();
        assert!(is_xcode_project(&dir));
        std::fs::write(dir.join("pubspec.yaml"), "name: app\n").unwrap();
        assert!(!is_xcode_project(&dir), "Flutter projects list their devices through Flutter");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
