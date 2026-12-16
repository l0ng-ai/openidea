//! What the user is told when gopls is configured for a checkout of Go's own source tree
//! (see [`ide_sdk::go_source_tree`]).

use ide_core::event::{EventSink, IdeEvent, NotifyLevel};
use ide_sdk::go_source_tree::{Outcome, Problem, Status};
use std::collections::HashMap;
use std::path::PathBuf;

/// The last outcome of each tree: one window can serve several (workspace members, the
/// tree's own nested modules) in any order.
pub(crate) type Seen = HashMap<PathBuf, Status>;

/// Logs and warns when a tree's outcome changed: the settings hook also runs for every
/// file of Inspect Code's scope. Returns whether it did.
pub(crate) fn report(seen: &mut Seen, sink: &dyn EventSink, outcome: Outcome) -> bool {
    let Outcome { tree, status } = outcome;
    if seen.get(&tree) == Some(&status) {
        return false;
    }
    match &status {
        Status::Applied(applied) => tracing::info!(
            goroot = %tree.display(),
            go = %applied.go.display(),
            tools = ?applied.toolexec.as_ref().map(|(tools, _)| tools),
            wrapper = ?applied.toolexec.as_ref().map(|(_, wrapper)| wrapper),
            "Go source tree: gopls uses the tree as GOROOT"
        ),
        Status::Skipped(reason) => {
            tracing::info!(tree = %tree.display(), "Go source tree: gopls settings left alone, {reason}");
        }
        Status::Unavailable { problem, path_from_server_settings } => {
            tracing::info!(tree = %tree.display(), ?problem, "Go source tree: the Go SDK can't be used");
            sink.emit(IdeEvent::Notify {
                level: NotifyLevel::Warning,
                title: "Go source tree analysis unavailable".into(),
                body: Some(message(&tree, problem, *path_from_server_settings)),
            });
        }
    }
    seen.insert(tree, status);
    true
}

/// Each sentence is a key of the frontend's text catalog, `{name}` standing for the values.
fn message(tree: &std::path::Path, problem: &Problem, path_from_server_settings: bool) -> String {
    let tree = tree.display();
    // A `PATH` from Settings › Language Servers hides whatever SDK is chosen.
    let fix = |otherwise: &'static str| {
        if path_from_server_settings {
            "Fix PATH in Settings › Languages & Frameworks › Language Servers."
        } else {
            otherwise
        }
    };
    let other_sdk = "Choose another SDK in Settings › Languages & Frameworks › Go.";
    let set_goroot = "Set GOROOT in Settings › Languages & Frameworks › Go.";
    match problem {
        Problem::NoGo => {
            format!("No Go installation was found for the Go source tree {tree}. {}", fix(set_goroot))
        }
        Problem::Shim { go } => format!(
            "No Go installation was found for the Go source tree {tree}: {} is not part of one. {}",
            go.display(),
            fix(
                "Set GOROOT in Settings › Languages & Frameworks › Go, or pin the Go version for the project with mise."
            )
        ),
        Problem::OldSdk { sdk, version, required } => format!(
            "The Go source tree {tree} needs Go {required} or newer, but the SDK {} is Go {version}. {}",
            sdk.display(),
            fix(other_sdk)
        ),
        Problem::IncompleteSdk { sdk } => format!(
            "The Go SDK {} has no build tools, so the Go source tree {tree} can't be analysed with it. {}",
            sdk.display(),
            fix(other_sdk)
        ),
        Problem::IncompleteTree => format!(
            "The Go source tree {tree} is only partly built: it has no build tools, and its bin folder comes first in PATH. {}",
            fix(set_goroot)
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_sdk::go_source_tree::Applied;
    use std::sync::Mutex;

    fn old_sdk(version: &str) -> Status {
        let problem = Problem::OldSdk { sdk: "/sdk".into(), version: version.into(), required: "1.26".into() };
        Status::Unavailable { problem, path_from_server_settings: false }
    }

    #[test]
    fn go_source_tree_reports_each_trees_changes_once() {
        let events = std::sync::Arc::new(Mutex::new(Vec::new()));
        let sink = {
            let events = events.clone();
            move |event| {
                if let IdeEvent::Notify { body, .. } = event {
                    events.lock().unwrap().push(body.unwrap());
                }
            }
        };
        let ok = Status::Applied(Applied { go: "/sdk/bin/go".into(), version: None, toolexec: None });
        let mut seen = Seen::default();
        let mut step = |tree: &str, status: &Status| {
            report(&mut seen, &sink, Outcome { tree: tree.into(), status: status.clone() })
        };
        // Whether something was said (a log line or a warning), and the warnings so far.
        for (tree, status, said, warnings) in [
            ("/a", old_sdk("1.25.8"), true, 1),
            ("/b", ok.clone(), true, 1),
            ("/a", old_sdk("1.25.8"), false, 1),
            ("/b", ok.clone(), false, 1),
            ("/a", old_sdk("1.24.0"), true, 2),
            ("/a", ok.clone(), true, 2),
            ("/a", old_sdk("1.24.0"), true, 3),
        ] {
            assert_eq!(step(tree, &status), said, "{tree} {status:?}");
            assert_eq!(events.lock().unwrap().len(), warnings, "{tree} {status:?}");
        }
        assert_eq!(
            events.lock().unwrap()[0],
            "The Go source tree /a needs Go 1.26 or newer, but the SDK /sdk is Go 1.25.8. Choose another SDK in Settings › Languages & Frameworks › Go."
        );
    }

    #[test]
    fn go_source_tree_warnings_name_the_setting_to_change() {
        let tree = std::path::Path::new("/tree");
        for problem in [
            Problem::NoGo,
            Problem::Shim { go: "/shims/go".into() },
            Problem::OldSdk { sdk: "/sdk".into(), version: "1.25.8".into(), required: "1.26".into() },
            Problem::IncompleteSdk { sdk: "/sdk".into() },
            Problem::IncompleteTree,
        ] {
            let text = message(tree, &problem, true);
            assert!(text.ends_with("Fix PATH in Settings › Languages & Frameworks › Language Servers."), "{text}");
            let text = message(tree, &problem, false);
            assert!(text.ends_with("Settings › Languages & Frameworks › Go.") || text.contains("mise"), "{text}");
        }
    }
}
