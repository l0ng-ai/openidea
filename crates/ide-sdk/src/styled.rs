//! `@styled/typescript-styled-plugin`: the tsserver plugin vtsls loads for CSS completion, hover
//! and diagnostics inside styled-components and emotion template literals (#6900). It matches
//! templates by tag name (`styled`, `css`, `createGlobalStyle`, `keyframes`, `injectGlobal`).

use std::path::Path;

/// The package (and tsserver plugin name) the IDE installs as the `typescript-styled-plugin` tool.
pub(crate) const PLUGIN: &str = "@styled/typescript-styled-plugin";
/// The CSS-in-JS libraries whose templates the plugin understands.
const LIBRARIES: &[&str] = &["styled-components", "@emotion/styled", "@emotion/react", "@emotion/css"];

fn depends(manifest: &Path) -> bool {
    std::fs::read_to_string(manifest)
        .is_ok_and(|text| crate::libraries::package_dependencies(&text).iter().any(|d| LIBRARIES.contains(&d.as_str())))
}

/// A package.json at `server_root`, above it, or in a package below it depends on one of them.
pub(crate) fn used(server_root: &Path) -> bool {
    server_root.ancestors().any(|dir| depends(&dir.join("package.json")))
        || crate::css_modules::files_below(server_root, "package.json").any(|p| depends(&p))
}

/// vtsls `globalPlugins` entry of the plugin installed under `location` (the folder holding its
/// `node_modules`).
pub(crate) fn tsserver_plugin(location: &Path) -> serde_json::Value {
    serde_json::json!({
        "name": PLUGIN,
        "location": location.to_string_lossy(),
        "enableForWorkspaceTypeScriptVersions": true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_package_depending_on_styled_components_or_emotion_turns_it_on() {
        let tmp = tempfile::tempdir().unwrap();
        let root = &ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join("apps/web/node_modules/dep")).unwrap();
        std::fs::write(root.join("package.json"), r#"{ "dependencies": { "react": "^19.0.0" } }"#).unwrap();
        let styled = r#"{ "dependencies": { "styled-components": "^6.1.0" } }"#;
        std::fs::write(root.join("apps/web/node_modules/dep/package.json"), styled).unwrap();
        assert!(!used(root), "dependencies don't count");
        std::fs::write(root.join("apps/web/package.json"), styled).unwrap();
        assert!(used(root), "a package below the server root");
        assert!(used(&root.join("apps/web/src")), "the package.json above");
        std::fs::write(root.join("apps/web/package.json"), r#"{ "devDependencies": { "@emotion/react": "^11" } }"#)
            .unwrap();
        assert!(used(root), "emotion");
        std::fs::write(root.join("apps/web/package.json"), r#"{ "dependencies": { "@emotion/cache": "^11" } }"#)
            .unwrap();
        assert!(!used(root));
    }
}
