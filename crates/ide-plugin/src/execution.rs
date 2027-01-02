//! Runs, keyed terminals and plugin-owned content editors (API 1.4).

use crate::HostError;
use serde::{Deserialize, Serialize};
use specta::Type;

/// ContentAction data exchanged with the IDE.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ContentAction {
    pub id: String,
    pub label: String,
    pub icon: Option<String>,
    pub primary: bool,
    pub save: bool,
}

/// ContentTab data exchanged with the IDE.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ContentTab {
    pub key: String,
    pub title: String,
    pub file_name: Option<String>,
    pub language: Option<String>,
    pub content: String,
    pub read_only: bool,
    pub actions: Vec<ContentAction>,
}

/// ContentDiff data exchanged with the IDE.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ContentDiff {
    pub left: String,
    pub right: String,
    pub left_label: Option<String>,
    pub right_label: Option<String>,
    pub title: Option<String>,
}

/// A diff opened by a plugin (API 1.10): `None` is a side where the file doesn't exist.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub left: Option<String>,
    pub right: Option<String>,
    pub left_label: Option<String>,
    pub right_label: Option<String>,
    pub title: Option<String>,
}

/// Where `open-file-diff-at` (API 1.24) or `open-review-diff-at` (API 1.25) scrolls the diff
/// viewer: a zero-based line of one side.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DiffPosition {
    pub line: u32,
    pub side: ReviewSide,
}

/// Validate plugin UI text against the host’s UTF-16 length limit.
pub fn validate_label(value: &str, max: usize) -> Result<(), HostError> {
    if value.is_empty() || value.encode_utf16().count() > max || value.chars().any(char::is_control) {
        return Err(HostError::Invalid(format!("expected 1-{max} characters without controls")));
    }
    Ok(())
}

const MAX_DIFF_LABEL: usize = 128;
const MAX_DIFF_TITLE: usize = 256;

fn clip_label(value: &mut Option<String>, max: usize) {
    let Some(value) = value else { return };
    if value.encode_utf16().count() <= max {
        return;
    }
    let mut units = 0;
    let mut end = 0;
    for (index, character) in value.char_indices() {
        let width = character.len_utf16();
        if units + width > max {
            break;
        }
        units += width;
        end = index + character.len_utf8();
    }
    value.truncate(end);
}

impl ContentDiff {
    /// Keep display labels within the host limits instead of rejecting the diff.
    pub(crate) fn clip_labels(&mut self) {
        clip_label(&mut self.left_label, MAX_DIFF_LABEL);
        clip_label(&mut self.right_label, MAX_DIFF_LABEL);
        clip_label(&mut self.title, MAX_DIFF_TITLE);
    }
}

impl FileDiff {
    /// Keep display labels within the host limits instead of rejecting the diff.
    pub(crate) fn clip_labels(&mut self) {
        clip_label(&mut self.left_label, MAX_DIFF_LABEL);
        clip_label(&mut self.right_label, MAX_DIFF_LABEL);
        clip_label(&mut self.title, MAX_DIFF_TITLE);
    }
}

/// Largest side of a plugin diff, in UTF-16 code units (earlier hosts allowed 1 MiB).
const MAX_DIFF_SIDE: usize = 8 << 20;

fn diff_side(value: &str, side: &str) -> Result<(), HostError> {
    if value.contains('\0') {
        return Err(HostError::Invalid(format!("the {side} side of the diff contains NUL")));
    }
    if value.encode_utf16().count() > MAX_DIFF_SIDE {
        return Err(HostError::Invalid(format!("diff too large: the {side} side is over {} MiB", MAX_DIFF_SIDE >> 20)));
    }
    Ok(())
}

pub fn validate_diff(diff: &ContentDiff) -> Result<(), HostError> {
    validate_diff_parts([Some(&diff.left), Some(&diff.right)], [&diff.left_label, &diff.right_label], &diff.title)
}

/// A `None` side doesn't exist (an added or deleted file); at least one side does.
pub fn validate_file_diff(diff: &FileDiff, name: Option<&str>) -> Result<(), HostError> {
    if let Some(name) = name {
        validate_label(name, 256)?;
    }
    validate_diff_parts([diff.left.as_ref(), diff.right.as_ref()], [&diff.left_label, &diff.right_label], &diff.title)
}

fn validate_diff_parts(
    sides: [Option<&String>; 2],
    labels: [&Option<String>; 2],
    title: &Option<String>,
) -> Result<(), HostError> {
    if sides.iter().all(Option::is_none) {
        return Err(HostError::Invalid("a diff needs at least one side".into()));
    }
    for (value, side) in sides.into_iter().zip(["left", "right"]) {
        if let Some(value) = value {
            diff_side(value, side)?;
        }
    }
    for value in labels.into_iter().flatten() {
        validate_label(value, MAX_DIFF_LABEL)?;
    }
    if let Some(title) = title {
        validate_label(title, MAX_DIFF_TITLE)?;
    }
    Ok(())
}

impl From<ContentDiff> for FileDiff {
    fn from(v: ContentDiff) -> Self {
        Self {
            left: Some(v.left),
            right: Some(v.right),
            left_label: v.left_label,
            right_label: v.right_label,
            title: v.title,
        }
    }
}

/// A complete replacement of the discussions for one immutable diff.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DiffReview {
    pub can_comment: bool,
    pub threads: Vec<ReviewThread>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReviewSide {
    Left,
    Right,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewThread {
    pub id: String,
    pub side: ReviewSide,
    /// Zero-based, inclusive range in the original side's text.
    pub start: u32,
    pub end: u32,
    pub resolved: bool,
    pub can_reply: bool,
    pub can_resolve: bool,
    pub comments: Vec<ReviewComment>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewComment {
    pub author: String,
    pub body: String,
    pub date: String,
}

/// Actions are scoped to the key and path supplied when the diff opened.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DiffReviewAction {
    /// Zero-based, inclusive range.
    Comment {
        side: ReviewSide,
        start: u32,
        end: u32,
        body: String,
    },
    Reply {
        thread: String,
        body: String,
    },
    SetResolved {
        thread: String,
        resolved: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DiffReviewEvent {
    pub request_id: String,
    pub key: String,
    pub path: String,
    pub action: DiffReviewAction,
}

/// ContentTabReply data exchanged with the IDE.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ContentTabReply {
    pub content: Option<String>,
    pub saved: Option<bool>,
    pub read_only: Option<bool>,
    pub status: Option<String>,
    pub error: Option<String>,
    pub diff: Option<ContentDiff>,
}

/// Output stream transport for a plugin-owned run configuration (API 1.18).
///
/// Ordinary pseudo-terminals combine stdout and stderr and can change
/// buffering, input handling, and terminal behavior.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PluginOutputMode {
    /// Separate stdout and stderr pipes in the Run console (default).
    #[default]
    Pipes,
    /// Pseudo-terminal ("Emulate terminal in output console").
    Pty,
}

/// Per-launch options for `run.start-with-options` (API 1.18).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginRunStartOptions {
    pub debug: bool,
    pub output_mode: Option<PluginOutputMode>,
}

/// Per-call options for `run.attach-debugger` (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginAttachOptions {
    /// How long the debugger may take to connect while the process starts (1 s to 60 s).
    pub timeout_ms: Option<u32>,
    /// Module directory (relative to the project root) whose sources breakpoints map to.
    pub module: Option<String>,
}

/// PluginRunConfiguration data exchanged with the IDE.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginRunConfiguration {
    pub id: String,
    pub name: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub test: bool,
    pub framework: Option<String>,
    /// API 1.9: variables added to the run's environment.
    #[serde(default)]
    pub env: Vec<(String, String)>,
    /// API 1.9: how Debug starts the configuration.
    #[serde(default)]
    pub debugger: Option<PluginDebugger>,
    /// API 1.18: default output stream transport (`pipes` or `pty`).
    #[serde(default)]
    pub output_mode: PluginOutputMode,
}

/// How Debug starts a plugin configuration (API 1.9 `launch-configurations.debugger`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum PluginDebugger {
    /// `program` under the debugger of this language id.
    #[serde(rename_all = "camelCase")]
    Launch { language: String },
    /// Run, then attach to the first matching process the run starts.
    #[serde(rename_all = "camelCase")]
    AttachChild { kind: String, command_contains: Option<String> },
    /// Build with an approved process, then launch the project-relative native executable.
    #[serde(rename_all = "camelCase")]
    LaunchBuilt { build: DebugBuildCommand, program: String, args: Vec<String> },
}

/// The compiler command for a native build-before-debug launch.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(deny_unknown_fields)]
pub struct DebugBuildCommand {
    pub program: String,
    pub args: Vec<String>,
}

/// RunStarted data exchanged with the IDE (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunStarted {
    pub id: String,
    pub config: String,
    pub debug: bool,
}

/// Draft passed to `run.upsert-configuration` (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunConfigDraft {
    pub id: Option<String>,
    pub type_id: String,
    pub name: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Vec<(String, String)>,
    pub params: Vec<(String, String)>,
    pub allow_parallel: bool,
}

/// RunExited data exchanged with the IDE.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RunExited {
    pub id: String,
    pub config: String,
    pub status: Option<i32>,
    pub killed: bool,
}

/// TerminalExited data exchanged with the IDE.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExited {
    pub id: String,
    pub key: String,
    pub status: Option<i32>,
    pub closed: bool,
}

/// ContentTabAction data exchanged with the IDE.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ContentTabAction {
    pub request_id: String,
    pub key: String,
    pub action: String,
    pub content: String,
}

/// Incremental test tree data.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TestStart {
    pub id: String,
    pub parent: Option<String>,
    pub name: String,
    pub location: Option<crate::Location>,
}

/// Incremental test tree data.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TestPassed {
    pub id: String,
    pub duration_ms: Option<u32>,
}

/// Incremental test tree data.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TestFailed {
    pub id: String,
    pub duration_ms: Option<u32>,
    pub message: String,
    pub expected: Option<String>,
    pub actual: Option<String>,
    pub location: Option<crate::Location>,
}

/// Incremental test tree data.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TestSkipped {
    pub id: String,
    pub reason: Option<String>,
}

/// Incremental test tree data.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TestOutput {
    pub id: String,
    pub text: String,
}

/// A test update, carried by the optional test-results export.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PluginTestEvent {
    SuiteStarted(TestStart),
    TestStarted(TestStart),
    Passed(TestPassed),
    Failed(TestFailed),
    Skipped(TestSkipped),
    Output(TestOutput),
    Other { kind: String, data: String },
}

/// Operation about to launch through a plugin-owned run target (API 1.5).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunTargetOperation {
    Run,
    Test,
}

/// Launch metadata available to a target validator; arguments and environment are omitted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunTargetLaunch {
    pub operation: RunTargetOperation,
    pub program: String,
    pub cwd: String,
}

#[cfg(test)]
mod diff_tests {
    use super::*;

    fn diff(left: String, right: String) -> ContentDiff {
        ContentDiff { left, right, left_label: None, right_label: None, title: None }
    }

    #[test]
    fn diff_sides_up_to_the_limit_open_and_larger_ones_say_why() {
        assert!(validate_diff(&diff("x".repeat(5 << 20), "y".repeat(MAX_DIFF_SIDE))).is_ok());
        let err = validate_diff(&diff(String::new(), "y".repeat(MAX_DIFF_SIDE + 1))).unwrap_err();
        assert!(
            matches!(&err, HostError::Invalid(m) if m == "diff too large: the right side is over 8 MiB"),
            "{err:?}"
        );
        assert!(
            matches!(validate_diff(&diff("a\0".into(), String::new())), Err(HostError::Invalid(m)) if m.contains("NUL"))
        );
    }

    #[test]
    fn a_file_diff_may_miss_one_side_but_not_both() {
        let side = |left: Option<&str>, right: Option<&str>| FileDiff {
            left: left.map(Into::into),
            right: right.map(Into::into),
            ..Default::default()
        };
        assert!(validate_file_diff(&side(None, Some("added\n")), None).is_ok());
        assert!(validate_file_diff(&side(Some("deleted\n"), None), None).is_ok());
        assert!(validate_file_diff(&side(Some(""), Some("")), None).is_ok());
        assert!(
            matches!(validate_file_diff(&side(None, None), None), Err(HostError::Invalid(m)) if m == "a diff needs at least one side")
        );
        let huge = "y".repeat(MAX_DIFF_SIDE + 1);
        assert!(
            matches!(validate_file_diff(&side(None, Some(&huge)), None), Err(HostError::Invalid(m)) if m == "diff too large: the right side is over 8 MiB")
        );
        assert!(
            matches!(validate_file_diff(&side(Some("a\0"), None), None), Err(HostError::Invalid(m)) if m.contains("NUL"))
        );
    }

    #[test]
    fn long_diff_labels_are_clipped_to_the_host_limits() {
        let long_label = format!("svn+ssh://example.test/repo/trunk/{} @ r244306", "p".repeat(120));
        let mut diff = FileDiff {
            left: Some("before".into()),
            right: Some("after".into()),
            left_label: Some(long_label.clone()),
            right_label: Some("r244307".into()),
            title: Some("t".repeat(MAX_DIFF_TITLE + 1)),
        };
        let error = validate_file_diff(&diff, None).unwrap_err();
        assert!(
            matches!(&error, HostError::Invalid(message) if message == "expected 1-128 characters without controls"),
            "{error:?}"
        );

        diff.clip_labels();
        assert!(validate_file_diff(&diff, None).is_ok());
        let left = diff.left_label.as_deref().unwrap();
        assert_eq!(left.encode_utf16().count(), MAX_DIFF_LABEL);
        assert!(long_label.starts_with(left));
        assert_eq!(diff.right_label.as_deref(), Some("r244307"));
        assert_eq!(diff.title.as_deref().unwrap().encode_utf16().count(), MAX_DIFF_TITLE);
    }

    #[test]
    fn clipping_a_label_keeps_whole_characters() {
        let mut diff = ContentDiff {
            left: "before".into(),
            right: "after".into(),
            left_label: Some(format!("{}😀", "a".repeat(127))),
            ..Default::default()
        };
        diff.clip_labels();
        let label = diff.left_label.unwrap();
        assert_eq!(label, "a".repeat(127));
        assert_eq!(label.encode_utf16().count(), 127);
    }
}
