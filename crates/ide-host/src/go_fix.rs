//! `go fix` for the Go files of a commit.

use crate::Host;
use ide_core::{IdeError, IdeResult, RequestId, TextEdit};
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

/// The edits `go fix` makes to a text snapshot of the Go file at `path`; none for other files and
/// vendored packages.
pub async fn go_fix_text(
    host: &Host,
    window: &str,
    path: PathBuf,
    text: String,
    request: RequestId,
) -> IdeResult<Vec<TextEdit>> {
    let project = host.project(window)?;
    let (Some(dir), Some(name)) = (path.parent(), path.file_name().and_then(|name| name.to_str())) else {
        return Err(IdeError::invalid("go fix requires a file path"));
    };
    if !path.is_absolute() {
        return Err(IdeError::invalid("go fix requires a file path"));
    }
    if !name.ends_with(".go") || text.len() as u64 > ide_vfs::LARGE_FILE_THRESHOLD {
        return Ok(Vec::new());
    }
    project.require_file_trust(&path)?;
    let (dir, name) = (dir.to_owned(), name.to_owned());
    let config_dir = host.config_dir.clone();
    let cancel = host.begin_project_read_request(window, request);
    let result = host
        .blocking(move || {
            let (root, settings) = crate::ops::dependencies::go_project(&project, &config_dir, &path)?;
            if vendored(&root, &path) {
                return Ok(Vec::new());
            }
            let mut env = BTreeMap::new();
            ide_sdk::go::configure_environment(&root, &settings, &mut env);
            let build = ide_sdk::go::build_settings(&settings.languages.go.build_tags);
            for (key, value) in build["env"].as_object().into_iter().flatten() {
                if let Some(value) = value.as_str() {
                    env.entry(key.clone()).or_insert_with(|| value.into());
                }
            }
            let flags: Vec<String> = build["buildFlags"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|f| f.as_str().map(str::to_owned))
                .collect();
            let search = env
                .get("PATH")
                .map(std::ffi::OsString::from)
                .unwrap_or_else(|| ide_core::tool_path::search_path_in(&dir));
            let go = ide_core::tool_path::find_command("go", &search, &dir)
                .ok_or_else(|| IdeError::unavailable("Go SDK is unavailable"))?;
            let go = || {
                let mut command = Command::new(&go);
                command.current_dir(&dir).env("PATH", &search).envs(&env);
                command
            };
            let fixed = ide_tools::go_fix::run_go_fix(&go, &name, &text, &flags, &cancel)?;
            Ok(crate::formatter::diff_edits(&ide_text::Document::new(&text), &fixed))
        })
        .await;
    host.end_request(request);
    result
}

fn vendored(root: &Path, path: &Path) -> bool {
    path.strip_prefix(root).unwrap_or(path).components().any(|part| part == Component::Normal("vendor".as_ref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_folders_below_the_project_count_as_vendored() {
        let root = Path::new("/home/vendor/app");
        assert!(vendored(root, Path::new("/home/vendor/app/vendor/example.com/x/x.go")));
        assert!(vendored(root, Path::new("/home/vendor/app/svc/vendor/x/x.go")));
        assert!(!vendored(root, Path::new("/home/vendor/app/vendors/x.go")));
        assert!(!vendored(root, Path::new("/home/vendor/app/vendor.go")));
    }
}
