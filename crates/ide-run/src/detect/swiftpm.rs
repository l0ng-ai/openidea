//! Swift packages (`Package.swift`): one `swift run <product>` per executable product, built
//! first by `swift build --product <product>` and debuggable with lldb-dap on the built
//! product (found by `swift build --show-bin-path` when debugging). Read from the manifest's source: `swift package describe` would
//! compile and run the manifest, and detection never runs the project's build code.

use super::zig::{call_body, code_only, string_at};
use super::{ConfigExt, config, read};
use crate::{BeforeLaunchTask, RunConfig};
use std::path::Path;

pub(super) fn detect(dir: &Path, out: &mut Vec<RunConfig>) {
    let Some(src) = read(&dir.join("Package.swift")) else { return };
    for product in executables(&code_only(&src), dir) {
        let mut c = config(
            format!("swiftpm:run:{product}"),
            format!("swift run {product}"),
            "swiftpm",
            "swift",
            &["run", "--skip-build", &product],
        )
        .debug("lldb-dap");
        c.extras.before_launch.push(BeforeLaunchTask {
            kind: "command".into(),
            target: format!("swift build --product {product}"),
            ..Default::default()
        });
        let exe = if cfg!(windows) { ".exe" } else { "" };
        c.extras.params.insert("program".into(), format!(".build/debug/{product}{exe}"));
        c.extras.params.insert("product".into(), product);
        out.push(c);
    }
}

/// The body of each `<call>(` in `src`, from just after its `(` to the matching `)`.
fn bodies<'a>(src: &'a str, call: &'a str) -> impl Iterator<Item = &'a str> + 'a {
    src.match_indices(call).map(move |(i, _)| call_body(src, i + call.len()))
}

/// The call's first argument, `name: "…"`.
fn name(body: &str) -> Option<String> {
    string_at(body.trim_start().strip_prefix("name:")?).filter(|n| !n.is_empty())
}

/// The string literals of a call's `targets: [ … ]` argument.
fn targets(body: &str) -> Vec<String> {
    let Some(at) = body.find("targets:") else { return Vec::new() };
    let Some(list) = body[at + "targets:".len()..].trim_start().strip_prefix('[') else { return Vec::new() };
    let list = &list[..list.find(']').unwrap_or(list.len())];
    list.split(',').filter_map(string_at).collect()
}

/// Declared `.executable` products, then executable targets no declared product builds:
/// SwiftPM gives each of those a product of its own name. A `.target` with a `main.swift`
/// (tools before 5.4) is an executable target too.
fn executables(src: &str, dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut built: Vec<String> = Vec::new();
    for body in bodies(src, ".executable(") {
        built.extend(targets(body));
        out.extend(name(body).filter(|n| !out.contains(n)));
    }
    let legacy =
        bodies(src, ".target(").filter_map(name).filter(|n| dir.join("Sources").join(n).join("main.swift").is_file());
    for target in bodies(src, ".executableTarget(").filter_map(name).chain(legacy) {
        if !built.contains(&target) && !out.contains(&target) {
            out.push(target);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const MANIFEST: &str = r#"// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "Greeter",
    products: [
        .executable(name: "greet", targets: ["Greet"]),
        .library(name: "GreeterKit", targets: ["GreeterKit"]),
        // .executable(name: "commented-out", targets: ["Old"]),
    ],
    targets: [
        .executableTarget(name: "Greet", dependencies: ["GreeterKit"]),
        .executableTarget(
            name: "tool"
        ),
        .target(name: "GreeterKit"),
        .target(name: "Legacy"),
        .testTarget(name: "GreeterKitTests", dependencies: ["GreeterKit"]),
    ]
)
"#;

    #[test]
    fn a_swift_package_gets_one_run_configuration_per_executable_product() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("Package.swift"), MANIFEST).unwrap();
        for target in ["GreeterKit", "Legacy"] {
            std::fs::create_dir_all(dir.path().join("Sources").join(target)).unwrap();
        }
        std::fs::write(dir.path().join("Sources/Legacy/main.swift"), "print(1)").unwrap();
        let mut out = Vec::new();
        detect(dir.path(), &mut out);
        let ids: Vec<_> = out.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["swiftpm:run:greet", "swiftpm:run:tool", "swiftpm:run:Legacy"]);
        let greet = &out[0];
        assert_eq!((greet.command.as_str(), greet.args.join(" ").as_str()), ("swift", "run --skip-build greet"));
        assert_eq!(greet.debug_adapter.as_deref(), Some("lldb-dap"));
        assert_eq!(greet.extras.before_launch[0].kind, "command");
        assert_eq!(greet.extras.before_launch[0].target, "swift build --product greet");
        let program = greet.extras.params.get("program").unwrap();
        assert!(program.starts_with(".build/debug/greet"));
    }
}
