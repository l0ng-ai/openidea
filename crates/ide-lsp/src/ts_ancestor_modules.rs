//! Ancestor `node_modules` outside the project: `tsserver` walks up parent
//! directories for `@types` (`typeRoots`) and auto-import package caches, so a
//! stray `node_modules` (e.g. from running `npm install` in `$HOME`) is loaded
//! into every TypeScript/JavaScript project below it, inflating memory and
//! polluting auto-imports.

use crate::{LspManager, Server};
use ide_core::IdeEvent;
use std::path::{Path, PathBuf};

const SERVERS: &[&str] = &["vtsls", "typescript-language-server"];

pub(crate) const MESSAGE_TEMPLATE: &str = "Found node_modules in an ancestor directory outside this project ({path}). TypeScript's language server indexes ancestor node_modules, which can cause high memory usage and unrelated auto-imports. Move or remove it if it is not needed, then restart the language server.";

fn format_message(ancestor_node_modules: &Path) -> String {
    MESSAGE_TEMPLATE.replace("{path}", &ancestor_node_modules.display().to_string())
}

/// Workspace markers that indicate an ancestor directory is an intentional monorepo root.
const WORKSPACE_MARKERS: &[&str] = &["pnpm-workspace.yaml", "turbo.json", "nx.json", "lerna.json", "rush.json"];

fn is_monorepo_root(dir: &Path) -> bool {
    if WORKSPACE_MARKERS.iter().any(|m| dir.join(m).is_file()) {
        return true;
    }
    let Ok(manifest) = std::fs::read_to_string(dir.join("package.json")) else {
        return false;
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&manifest) else {
        return false;
    };
    json.get("workspaces").is_some_and(|w| !w.is_null())
}

fn has_non_empty_node_modules(dir: &Path) -> Option<PathBuf> {
    let nm = dir.join("node_modules");
    if !nm.is_dir() {
        return None;
    }
    let has_entry = std::fs::read_dir(&nm).ok()?.next().is_some();
    has_entry.then_some(nm)
}

/// Nearest git repository root at or above `project_root` (`.git` dir or worktree file).
fn git_root_of(project_root: &Path) -> Option<PathBuf> {
    project_root.ancestors().find(|dir| dir.join(".git").exists()).map(Path::to_path_buf)
}

/// Finds a stray `node_modules` directory in an ancestor strictly outside the project
/// (and outside its git repository / monorepo workspace root, if any).
pub(crate) fn find_stray_ancestor_node_modules(project_root: &Path) -> Option<PathBuf> {
    if !project_root.join("package.json").is_file() && !project_root.join("node_modules").is_dir() {
        return None;
    }
    // Stay strictly above the project's git root so monorepo packages inside the
    // same repository never warn about their hoisted root `node_modules`.
    let boundary = git_root_of(project_root).unwrap_or_else(|| project_root.to_path_buf());
    for ancestor in boundary.ancestors().skip(1) {
        if is_monorepo_root(ancestor) {
            continue;
        }
        if let Some(nm) = has_non_empty_node_modules(ancestor) {
            return Some(nm);
        }
    }
    None
}

impl LspManager {
    pub(crate) async fn check_ts_ancestor_modules(&self, server: &Server) {
        if !SERVERS.contains(&server.name.as_str()) {
            return;
        }
        let root = server.root.clone();
        let server_name = server.name.clone();
        let Some(me) = self.me.upgrade() else { return };
        let _ = tokio::task::spawn_blocking(move || {
            let Some(stray) = find_stray_ancestor_node_modules(&root) else {
                return;
            };
            let message = format_message(&stray);
            if !me.shutting_down.load(std::sync::atomic::Ordering::Acquire) && me.first_message(&server_name, &message)
            {
                me.sink.emit(IdeEvent::LanguageServerWarning {
                    name: server_name,
                    message,
                    install_tool: String::new(),
                });
            }
        })
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn make_pkg(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("package.json"), r#"{"name":"app"}"#).unwrap();
    }

    fn make_stray_nm(dir: &Path) {
        fs::create_dir_all(dir.join("node_modules/some-pkg")).unwrap();
    }

    #[test]
    fn detects_stray_ancestor_node_modules_outside_git_repo() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        make_stray_nm(&home);
        fs::write(home.join("package.json"), r#"{"dependencies":{"hardhat":"^2.0.0"}}"#).unwrap();

        let project = home.join("repo/app");
        make_pkg(&project);
        fs::create_dir_all(project.join(".git")).unwrap();

        assert_eq!(find_stray_ancestor_node_modules(&project), Some(home.join("node_modules")));
    }

    #[test]
    fn ignores_hoisted_node_modules_inside_same_git_monorepo() {
        let tmp = TempDir::new().unwrap();
        let mono = tmp.path().join("mono");
        fs::create_dir_all(mono.join(".git")).unwrap();
        make_stray_nm(&mono);

        let pkg = mono.join("packages/web");
        make_pkg(&pkg);

        assert_eq!(find_stray_ancestor_node_modules(&pkg), None);
    }

    #[test]
    fn ignores_non_git_ancestor_with_workspaces_field() {
        let tmp = TempDir::new().unwrap();
        let mono = tmp.path().join("mono");
        make_stray_nm(&mono);
        fs::write(mono.join("package.json"), r#"{"private":true,"workspaces":["packages/*"]}"#).unwrap();

        let pkg = mono.join("packages/web");
        make_pkg(&pkg);

        assert_eq!(find_stray_ancestor_node_modules(&pkg), None);
    }

    #[test]
    fn ignores_non_git_ancestor_with_pnpm_workspace() {
        let tmp = TempDir::new().unwrap();
        let mono = tmp.path().join("mono");
        make_stray_nm(&mono);
        fs::write(mono.join("pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n").unwrap();

        let pkg = mono.join("packages/web");
        make_pkg(&pkg);

        assert_eq!(find_stray_ancestor_node_modules(&pkg), None);
    }

    #[test]
    fn ignores_empty_ancestor_node_modules() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        fs::create_dir_all(home.join("node_modules")).unwrap();

        let project = home.join("repo/app");
        make_pkg(&project);
        fs::create_dir_all(project.join(".git")).unwrap();

        assert_eq!(find_stray_ancestor_node_modules(&project), None);
    }

    #[test]
    fn ignores_project_without_manifest_or_node_modules() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        make_stray_nm(&home);

        let project = home.join("scratch");
        fs::create_dir_all(&project).unwrap();

        assert_eq!(find_stray_ancestor_node_modules(&project), None);
    }
}
