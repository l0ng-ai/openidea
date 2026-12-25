//! Select and locate an isolated managed Vue language-server version.

use std::path::{Path, PathBuf};

pub const SERVER: &str = "vue-language-server";
pub(crate) const PACKAGE: &str = "@vue/language-server";
const LEGACY: &str = "3.0.x";

/// The versioned executable is looked up only in the IDE's managed tools directory.
pub fn install_hint(release: &str) -> String {
    format!(
        "This project needs Vue Language Server {release}. Install it from the project's \
         Settings › Languages & Frameworks › Language Servers."
    )
}

/// A chosen version wins over project detection. Invalid values are never given to npm.
pub fn release<'a>(project: Option<&Path>, preferred: &'a str) -> &'a str {
    let preferred = preferred.trim();
    if preferred == "latest" || preferred == LEGACY || exact_version(preferred) {
        return preferred;
    }
    if project.and_then(uses_vue_two) == Some(true) { LEGACY } else { "latest" }
}

fn exact_version(value: &str) -> bool {
    let (release, build) = value.split_once('+').map_or((value, None), |(a, b)| (a, Some(b)));
    let (core, pre) = release.split_once('-').map_or((release, None), |(a, b)| (a, Some(b)));
    let valid_suffix = |suffix: &str| {
        suffix.split('.').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    };
    core.split('.').count() == 3
        && core.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        && pre.is_none_or(valid_suffix)
        && build.is_none_or(valid_suffix)
}

fn read_manifest(path: &Path) -> Option<serde_json::Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

pub fn uses_vue_two(project: &Path) -> Option<bool> {
    let manifest = read_manifest(&project.join("package.json"))?;
    let dependency = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
        .iter()
        .find_map(|group| manifest[*group]["vue"].as_str())?;
    let dependency = dependency.trim().strip_prefix("npm:vue@").unwrap_or(dependency.trim());
    if !matches!(dependency, "" | "*" | "latest" | "workspace:*" | "workspace:^" | "workspace:~")
        && !["file:", "link:", "git:", "https:", "npm:"].iter().any(|&prefix| dependency.starts_with(prefix))
    {
        return Some(dependency.strip_prefix("workspace:").unwrap_or(dependency).split("||").all(vue_two_range));
    }
    // A package-manager alias or workspace range may only identify its version once installed.
    let installed = read_manifest(&project.join("node_modules/vue/package.json"));
    Some(installed.as_ref().and_then(|p| p["version"].as_str()).is_some_and(vue_two_range))
}

fn vue_two_range(value: &str) -> bool {
    let value = value.trim();
    let major_two = |version: &str| {
        let version = version.trim().trim_start_matches(['=', '^', '~', 'v']).trim();
        version == "2" || version.starts_with("2.")
    };
    if let Some((_, limit)) = value.split_once('<') {
        let limit = limit.trim();
        if let Some(inclusive) = limit.strip_prefix('=') {
            if inclusive.split_whitespace().next().is_some_and(major_two) {
                return true;
            }
        } else if matches!(limit.split_whitespace().next(), Some("3" | "3.0" | "3.0.0" | "3.0.0-0")) {
            return true;
        }
    }
    if let Some((minimum, maximum)) = value.split_once(" - ") {
        return major_two(minimum) && major_two(maximum);
    }
    major_two(value)
}

/// Extra releases stay off the process PATH and keep their own paired TypeScript package.
pub(crate) fn managed_prefix(tools: &Path, release: &str) -> PathBuf {
    tools.join("vue-language-server-versions").join(release)
}

pub fn managed_command(data: &Path, release: &str) -> PathBuf {
    managed_prefix(&crate::tools_dir(data), release).join("node_modules/.bin").join(if cfg!(windows) {
        "vue-language-server.cmd"
    } else {
        SERVER
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_release_and_overrides() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        for (version, expected) in [
            ("^2.7.16", LEGACY),
            (">=2.6 <3", LEGACY),
            ("<=2.7.x", LEGACY),
            ("~2", LEGACY),
            ("^3.4.0", "latest"),
            ("^2.7.16 || ^3.4.0", "latest"),
        ] {
            std::fs::write(root.join("package.json"), serde_json::json!({"dependencies":{"vue":version}}).to_string())
                .unwrap();
            assert_eq!(release(Some(root), ""), expected);
            assert_eq!(release(Some(root), "3.0.6"), "3.0.6");
            assert_eq!(release(Some(root), "latest"), "latest");
            assert_eq!(release(Some(root), "../unsafe"), expected);
        }
        assert_eq!(release(None, LEGACY), LEGACY);
    }
}
