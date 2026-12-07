//! SwiftPM launch integration: a launch request may carry
//! `"swiftpm": {"product": "greet", "buildArgs": ["-c", "release"]}` instead of `program`.
//! The run configuration's before launch task has built the product; this asks
//! `swift build <buildArgs> --show-bin-path` where it went (`.build/<triple>/<configuration>`,
//! or wherever `--scratch-path` / `--build-path` put it) and launches it from there.

use crate::adapter::find_binary;
use ide_core::{IdeError, IdeResult};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;

/// `swift build` arguments that print the bin path for `buildArgs` without building.
pub fn bin_path_args(swiftpm: &Value) -> Vec<String> {
    let mut args = vec!["build".to_owned()];
    if let Some(a) = swiftpm.get("buildArgs").and_then(Value::as_array) {
        args.extend(a.iter().filter_map(|v| v.as_str().map(str::to_owned)));
    }
    args.push("--show-bin-path".into());
    args
}

/// The built product of `swiftpm` (see the module docs).
pub async fn program(cwd: &Path, swiftpm: &Value, cancel: &ide_core::CancellationToken) -> IdeResult<PathBuf> {
    let product = swiftpm
        .get("product")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| IdeError::invalid("the SwiftPM launch names no product"))?;
    let swift = find_binary("swift", cwd).ok_or_else(|| IdeError::unavailable("`swift` not found on PATH"))?;
    let args = bin_path_args(swiftpm);
    let mut cmd = tokio::process::Command::new(swift);
    cmd.current_dir(cwd);
    ide_core::process::prepare(cmd.as_std_mut());
    cmd.args(&args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let out = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(IdeError::cancelled()),
        out = cmd.output() => out.map_err(|e| IdeError::unavailable(format!("failed to run swift: {e}")))?,
    };
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(IdeError::invalid(format!("swift {} failed: {}", args.join(" "), err.trim())));
    }
    // The bin path is the last line: SwiftPM may print warnings about the manifest first.
    let stdout = String::from_utf8_lossy(&out.stdout);
    let dir = stdout.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or_default();
    if dir.is_empty() {
        return Err(IdeError::invalid("swift build --show-bin-path printed no path"));
    }
    let exe = if cfg!(windows) { format!("{product}.exe") } else { product.to_owned() };
    Ok(cwd.join(dir).join(exe))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn asks_swift_build_for_the_bin_path_of_the_run_configurations_build() {
        assert_eq!(bin_path_args(&json!({"product": "greet"})), ["build", "--show-bin-path"]);
        assert_eq!(
            bin_path_args(&json!({"product": "greet", "buildArgs": ["-c", "release"]})),
            ["build", "-c", "release", "--show-bin-path"]
        );
    }
}
