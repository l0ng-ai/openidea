//! Automatic project icon detection (conventional files, declared icons, GitHub avatar).
use crate::ops::blocking_value;
use ide_command::command;
use ide_workspace::project_icon::DetectedProjectIcon;
use std::path::PathBuf;

/// The icon detected for `root`: an image in the project as a `data:` URL, or a GitHub owner avatar.
/// `None` means nothing matched, and callers fall back to coloured initials.
#[command(trust = always)]
pub async fn project_detect_icon(root: PathBuf) -> Option<DetectedProjectIcon> {
    blocking_value(move || ide_workspace::project_icon::detect(&root)).await.ok().flatten()
}

ide_command::domain!(project_icon: project_detect_icon);
