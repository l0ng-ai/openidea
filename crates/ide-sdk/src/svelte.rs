//! `typescript-svelte-plugin`: the tsserver plugin vtsls loads in Svelte projects so that
//! TypeScript and JavaScript files see `.svelte` components (go to definition, find usages,
//! rename, prop types). Installed with the Svelte language server tool.

use crate::libraries::package_dependencies;
use crate::npm::{find_command, package_dir};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// The command of the `svelte-language-server` tool, and the key of its path in settings.
pub(crate) const COMMAND: &str = "svelteserver";
const PACKAGE: &str = "svelte-language-server";
pub(crate) const PLUGIN: &str = "typescript-svelte-plugin";
/// The file extension the plugin adds to tsserver.
pub(crate) const EXTENSION: &str = "svelte";
/// Package dependencies that indicate a Svelte project.
const SVELTE_PACKAGES: &[&str] = &["svelte", "@sveltejs/kit"];
const CONFIGS: &[&str] = &["svelte.config.js", "svelte.config.mjs", "svelte.config.cjs", "svelte.config.ts"];

/// The folder holding the `node_modules` with the plugin next to the `svelteserver` command's
/// package (the IDE's tools dir, a global npm prefix; for pnpm, an enclosing `node_modules`),
/// else `None`: a server installed without it (by an older release) loads no plugin. Never
/// looks above the server's outermost `node_modules`, where an unrelated install could be.
pub(crate) fn plugin_location(command: &str, path: &OsStr) -> Option<PathBuf> {
    let server = package_dir(&find_command(command, path)?, PACKAGE)?;
    server
        .ancestors()
        .filter(|dir| dir.file_name() == Some(OsStr::new("node_modules")))
        .find(|modules| modules.join(PLUGIN).join("package.json").is_file())
        .and_then(Path::parent)
        .map(Path::to_path_buf)
}

fn manifest_uses_svelte(manifest: &Path) -> bool {
    std::fs::read_to_string(manifest)
        .is_ok_and(|text| package_dependencies(&text).iter().any(|d| SVELTE_PACKAGES.contains(&d.as_str())))
}

fn svelte_project(dir: &Path) -> bool {
    manifest_uses_svelte(&dir.join("package.json")) || CONFIGS.iter().any(|c| dir.join(c).is_file())
}

/// Whether `server_root` or `project_root` uses Svelte: a manifest depending on it or a
/// `svelte.config.*` at or above them, a monorepo package below `server_root`, or a `.svelte`
/// file under it.
pub(crate) fn used(server_root: &Path, project_root: &Path) -> bool {
    crate::npm::project_uses(server_root, project_root, svelte_project, manifest_uses_svelte, EXTENSION)
}

/// vtsls `globalPlugins` entry of the plugin installed under `location`. The plugin checks
/// itself that the project's `svelte` package resolves, and reads `.svelte` files from disk.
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

    fn touch(p: &Path) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, "{}").unwrap();
    }

    #[test]
    fn the_plugin_is_found_next_to_the_server_package_only() {
        let tmp = tempfile::tempdir().unwrap();
        let t = tmp.path();
        let bin = t.join("tools/node_modules/.bin").join(if cfg!(windows) { "svelteserver.cmd" } else { COMMAND });
        touch(&bin);
        touch(&t.join("tools/node_modules/svelte-language-server/package.json"));
        let path = std::env::join_paths([t.join("tools/node_modules/.bin")]).unwrap();
        // Installed by a release that didn't add the plugin: none, even with an unrelated
        // install above the tools dir (`npm i` run in the home folder).
        assert_eq!(plugin_location(COMMAND, &path), None);
        touch(&t.join("node_modules/typescript-svelte-plugin/package.json"));
        assert_eq!(plugin_location(COMMAND, &path), None);
        touch(&t.join("tools/node_modules/typescript-svelte-plugin/package.json"));
        assert_eq!(plugin_location(COMMAND, &path), Some(t.join("tools")));
        assert_eq!(plugin_location("not-installed", &path), None);

        // A global npm install (`%APPDATA%\npm`), by its path in settings.
        let global = t.join("npm");
        let shim = global.join(if cfg!(windows) { "svelteserver.cmd" } else { COMMAND });
        touch(&shim);
        touch(&global.join("node_modules/svelte-language-server/package.json"));
        let shim = shim.to_string_lossy();
        assert_eq!(plugin_location(&shim, OsStr::new("")), None);
        touch(&global.join("node_modules/typescript-svelte-plugin/package.json"));
        assert_eq!(plugin_location(&shim, OsStr::new("")), Some(global));
    }

    #[test]
    fn used_matches_svelte_manifests_configs_and_components_only() {
        let tmp = tempfile::tempdir().unwrap();
        let root = &ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join("apps/web/node_modules/dep")).unwrap();
        std::fs::write(root.join("package.json"), r#"{"dependencies":{"react":"^19.0.0"}}"#).unwrap();
        std::fs::write(root.join("apps/web/node_modules/dep/package.json"), r#"{"dependencies":{"svelte":"^5"}}"#)
            .unwrap();
        std::fs::write(root.join("apps/web/node_modules/dep/Comp.svelte"), "<p></p>").unwrap();
        assert!(!used(root, root), "dependencies inside node_modules do not count");

        std::fs::write(root.join("apps/web/package.json"), r#"{"devDependencies":{"@sveltejs/kit":"^2"}}"#).unwrap();
        assert!(used(root, root), "monorepo package using SvelteKit");
        assert!(used(&root.join("apps/web/src"), root), "subdir under a Svelte manifest");
        std::fs::remove_file(root.join("apps/web/package.json")).unwrap();
        assert!(!used(root, root));

        std::fs::write(root.join("apps/web/svelte.config.js"), "export default {};").unwrap();
        assert!(used(&root.join("apps/web"), root), "svelte.config.js");
        std::fs::remove_file(root.join("apps/web/svelte.config.js")).unwrap();

        std::fs::write(root.join("apps/web/App.svelte"), "<p></p>").unwrap();
        assert!(used(root, root), "a .svelte component");
    }
}
