//! Xcode test configurations: `xcodebuild test` for each scheme whose `TestAction` has tests,
//! through the CocoaPods workspace when the project has one.
//! The simulator destination and the result bundle are added at launch (`xcode::prepare_test`).

use super::{ConfigExt, config};
use crate::RunConfig;
use std::path::Path;

pub(super) fn detect(root: &Path, out: &mut Vec<RunConfig>) {
    // With a Podfile every scheme is built through the Pods workspace, assuming one app project
    // per folder: the workspace `pod install` writes links that project's targets.
    let pods = crate::xcode::pods_workspace(root);
    for scheme in crate::xcode::schemes(root) {
        if !scheme.has_tests {
            continue;
        }
        let path = pods.as_ref().unwrap_or(&scheme.container);
        let Some(container) = path.file_name().and_then(|n| n.to_str()) else { continue };
        let flag = if container.ends_with(".xcworkspace") { "-workspace" } else { "-project" };
        out.push(
            config(
                format!("xcode:test:{container}:{}", scheme.name),
                format!("Test {}", scheme.name),
                "xcode-test",
                "xcodebuild",
                &["test", flag, container, "-scheme", &scheme.name],
            )
            .test(),
        );
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn one_test_configuration_per_scheme_with_tests() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/xcode");
        let mut out = Vec::new();
        super::detect(&root, &mut out);
        let found: Vec<_> = out.iter().map(|c| (c.id.as_str(), c.args.join(" "), c.is_test)).collect();
        assert_eq!(
            found,
            [
                ("xcode:test:App.xcodeproj:App", "test -project App.xcodeproj -scheme App".to_owned(), true),
                (
                    "xcode:test:App.xcworkspace:Everything",
                    "test -workspace App.xcworkspace -scheme Everything".to_owned(),
                    true
                ),
            ]
        );
    }
    use std::path::Path;
}
