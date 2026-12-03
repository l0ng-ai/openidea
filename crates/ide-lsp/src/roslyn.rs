//! Roslyn applies a changed `.editorconfig` at once, but reads a new one (as a severity quick fix
//! creates) only when a project reloads.

use std::path::PathBuf;

pub(crate) const NAME: &str = "roslyn-language-server";

/// The projects to report as changed for the `.editorconfig` files among `created`.
pub(crate) fn projects_under_new_editorconfigs(created: &[PathBuf]) -> Vec<PathBuf> {
    created
        .iter()
        .filter(|p| p.file_name().is_some_and(|n| n == ".editorconfig"))
        .filter_map(|p| p.parent())
        .flat_map(|dir| ignore::WalkBuilder::new(dir).build().flatten())
        .map(ignore::DirEntry::into_path)
        .filter(|p| p.extension().is_some_and(|x| x == "csproj" || x == "vbproj"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_editorconfig_reloads_the_projects_below_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::fs::write(root.join("a/A.csproj"), "").unwrap();
        std::fs::write(root.join("a/A.cs"), "").unwrap();
        assert_eq!(projects_under_new_editorconfigs(&[root.join(".editorconfig")]), [root.join("a/A.csproj")]);
        assert!(projects_under_new_editorconfigs(&[root.join("a/A.cs")]).is_empty());
    }
}
