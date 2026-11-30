//! Product › Clean Build Folder and deleting a project's DerivedData, for the `kind = "xcode"`
//! configurations of `crate::detect::xcode`.
use crate::xcode::{SIMULATOR_PARAM, build_args, default_simulator};
use ide_core::{IdeError, IdeResult};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The configuration kind of a Clean Build Folder run; its params are an `xcode` configuration's.
pub const KIND: &str = "xcode-clean";

/// Where the IDE's runs of a project build: `xcodebuild -derivedDataPath`, under the project's cache.
pub fn ide_derived_data(cache_dir: &Path) -> PathBuf {
    cache_dir.join("xcode/DerivedData")
}

/// Turns a [`KIND`] configuration into `xcodebuild clean` of the build its `xcode` configuration
/// runs: the same container, scheme, configuration, simulator and DerivedData.
pub fn prepare(cache_dir: &Path, config: &mut crate::RunConfig) -> IdeResult<()> {
    let params = &config.extras.params;
    let udid = match params.get(SIMULATOR_PARAM).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(udid) => udid.to_owned(),
        None => default_simulator().ok_or_else(|| IdeError::unavailable("No iOS simulator is available"))?,
    };
    config.args = clean_args(params, &udid, &ide_derived_data(cache_dir)).map_err(IdeError::invalid)?;
    config.command = "xcodebuild".into();
    Ok(())
}

fn clean_args(params: &BTreeMap<String, String>, udid: &str, derived_data: &Path) -> Result<Vec<String>, String> {
    let mut args = build_args(params, udid, derived_data)?;
    args.push("clean".into());
    Ok(args)
}

/// `xcodebuild -showBuildSettings -json` of the scheme as Xcode builds it: no destination and no
/// `-derivedDataPath`, so the build folder is the one in Xcode's DerivedData location.
fn settings_args(params: &BTreeMap<String, String>) -> Result<Vec<String>, String> {
    let param = |key: &str| params.get(key).map(|v| v.trim()).filter(|v| !v.is_empty());
    let container = param("container").ok_or("No Xcode project or workspace is set")?;
    let scheme = param("scheme").ok_or("No scheme is set")?;
    let flag = if container.ends_with(".xcworkspace") { "-workspace" } else { "-project" };
    let mut args = vec![flag.to_owned(), container.to_owned(), "-scheme".to_owned(), scheme.to_owned()];
    if let Some(configuration) = param("configuration") {
        args.extend(["-configuration".to_owned(), configuration.to_owned()]);
    }
    args.extend(["-showBuildSettings".to_owned(), "-json".to_owned()]);
    Ok(args)
}

/// The project's `<Name>-<hash>` folder in Xcode's DerivedData: the ancestor of the build
/// settings' `BUILD_DIR` (else `OBJROOT`) that sits directly in a `DerivedData` folder. `None`
/// when the build folder is elsewhere (a custom DerivedData location or a legacy `build/`).
pub fn derived_data_of(settings: &str) -> Option<PathBuf> {
    let json: serde_json::Value = serde_json::from_str(settings).ok()?;
    let build = json.as_array()?.iter().find_map(|t| {
        let s = &t["buildSettings"];
        s["BUILD_DIR"].as_str().or(s["OBJROOT"].as_str()).filter(|v| !v.is_empty())
    })?;
    Path::new(build)
        .ancestors()
        .find(|dir| dir.parent().and_then(Path::file_name).is_some_and(|name| name == "DerivedData"))
        .map(Path::to_path_buf)
}

/// The existing DerivedData folders of an `xcode` configuration's project: Xcode's
/// `<Name>-<hash>` one (Xcode's own builds and the scheme's tests) and the IDE's runs' one.
/// `dir` is the configuration's working directory.
pub fn derived_data_dirs(dir: &Path, cache_dir: &Path, params: &BTreeMap<String, String>) -> IdeResult<Vec<PathBuf>> {
    let args = settings_args(params).map_err(IdeError::invalid)?;
    let mut cmd = std::process::Command::new("xcodebuild");
    cmd.args(&args).current_dir(dir);
    let out = ide_core::process::prepare(&mut cmd)
        .output()
        .map_err(|e| IdeError::unavailable(format!("Cannot run xcodebuild: {e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(IdeError::invalid(format!("xcodebuild {} failed:\n{}", args.join(" "), err.trim())));
    }
    let xcode = derived_data_of(&String::from_utf8_lossy(&out.stdout));
    Ok(xcode.into_iter().chain([ide_derived_data(cache_dir)]).filter(|d| d.is_dir()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn clean_cleans_the_build_a_run_makes() {
        let p = params(&[("container", "App.xcworkspace"), ("scheme", "App"), ("configuration", "Debug")]);
        assert_eq!(
            clean_args(&p, "UDID", Path::new("/cache/xcode/DerivedData")).unwrap(),
            [
                "-workspace",
                "App.xcworkspace",
                "-scheme",
                "App",
                "-configuration",
                "Debug",
                "-destination",
                "id=UDID",
                "-derivedDataPath",
                "/cache/xcode/DerivedData",
                "clean"
            ]
        );
        assert_eq!(ide_derived_data(Path::new("/cache")), Path::new("/cache/xcode/DerivedData"));
    }

    #[test]
    fn build_settings_are_read_where_xcode_builds() {
        let p = params(&[("container", "App.xcodeproj"), ("scheme", "App")]);
        assert_eq!(
            settings_args(&p).unwrap(),
            ["-project", "App.xcodeproj", "-scheme", "App", "-showBuildSettings", "-json"]
        );
        assert!(settings_args(&params(&[("container", "App.xcodeproj")])).is_err());
    }

    #[test]
    fn derived_data_is_the_folder_in_derived_data_that_holds_the_build() {
        let settings = |key: &str, dir: &str| format!(r#"[{{"target":"App","buildSettings":{{"{key}":"{dir}"}}}}]"#);
        let dd = "/Users/me/Library/Developer/Xcode/DerivedData/App-abcdef";
        assert_eq!(derived_data_of(&settings("BUILD_DIR", &format!("{dd}/Build/Products"))), Some(dd.into()));
        assert_eq!(
            derived_data_of(&settings("OBJROOT", &format!("{dd}/Build/Intermediates.noindex"))),
            Some(dd.into())
        );
        // A custom location or a legacy build folder: nothing to delete.
        assert_eq!(derived_data_of(&settings("BUILD_DIR", "/Volumes/Builds/App-abcdef/Build/Products")), None);
        assert_eq!(derived_data_of(&settings("BUILD_DIR", "/src/App/build")), None);
        // The DerivedData folder itself is never the answer.
        assert_eq!(derived_data_of(&settings("BUILD_DIR", "/x/DerivedData")), None);
        assert_eq!(derived_data_of("not json"), None);
    }
}
