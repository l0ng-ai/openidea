//! Roslyn applies a changed `.editorconfig` at once, but reads a new one (as a severity quick fix
//! creates) only when a project reloads. With `--autoLoadProjects` it loads the solution or the
//! projects below its root, not the projects they reference from elsewhere (a sibling folder
//! without a solution file), which are opened for it with `project/open`.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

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

fn is_project(path: &Path) -> bool {
    path.extension().is_some_and(|x| x == "csproj" || x == "vbproj")
}

/// The projects outside `root` that the projects below it reference, directly or through each
/// other. A reference built from MSBuild properties (`$(…)`) is left to the server.
pub(crate) fn referenced_projects_outside(root: &Path) -> Vec<PathBuf> {
    let mut queue: Vec<PathBuf> = ignore::WalkBuilder::new(root)
        .build()
        .flatten()
        .map(ignore::DirEntry::into_path)
        .filter(|p| is_project(p))
        .collect();
    let mut seen: BTreeSet<PathBuf> = queue.iter().cloned().collect();
    let mut outside = Vec::new();
    while let Some(project) = queue.pop() {
        let (Ok(text), Some(dir)) = (std::fs::read_to_string(&project), project.parent()) else { continue };
        for include in project_references(&text) {
            let Ok(path) = dunce::canonicalize(dir.join(include.replace('\\', "/"))) else { continue };
            if is_project(&path) && seen.insert(path.clone()) {
                if !path.starts_with(root) {
                    outside.push(path.clone());
                }
                queue.push(path);
            }
        }
    }
    outside
}

/// The `Include` paths of a project file's `<ProjectReference>` items.
fn project_references(text: &str) -> Vec<&str> {
    text.split("<ProjectReference")
        .skip(1)
        .filter_map(|item| {
            let item = &item[..item.find('>').unwrap_or(item.len())];
            let (_, rest) = item.split_once("Include")?;
            let rest = rest.trim_start().strip_prefix('=')?.trim_start();
            let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
            let value = &rest[1..];
            let value = &value[..value.find(quote)?];
            (!value.contains("$(")).then_some(value)
        })
        .flat_map(|value| value.split(';').map(str::trim).filter(|v| !v.is_empty()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_referenced_from_outside_the_root_are_found_through_each_other() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let write = |path: &str, text: &str| {
            std::fs::create_dir_all(base.join(path).parent().unwrap()).unwrap();
            std::fs::write(base.join(path), text).unwrap();
        };
        write(
            "App/App.csproj",
            "<Project><ItemGroup>\n<ProjectReference Include=\"..\\Lib\\Lib.csproj\" />\n\
             <ProjectReference Include='../Missing/Missing.csproj'/>\n\
             <ProjectReference Include=\"$(Root)/Gen/Gen.csproj\" />\n\
             <ProjectReference Include=\"Inner/Inner.csproj\"></ProjectReference></ItemGroup></Project>",
        );
        write("App/Inner/Inner.csproj", "<Project />");
        write(
            "Lib/Lib.csproj",
            "<Project><ItemGroup><ProjectReference Include=\"../Core/Core.csproj\"/></ItemGroup></Project>",
        );
        write(
            "Core/Core.csproj",
            "<Project><ItemGroup><ProjectReference Include=\"../App/App.csproj\"/></ItemGroup></Project>",
        );
        write("Other/Other.csproj", "<Project />");
        let mut found = referenced_projects_outside(&base.join("App"));
        found.sort();
        assert_eq!(found, [base.join("Core/Core.csproj"), base.join("Lib/Lib.csproj")]);
        assert!(referenced_projects_outside(&base).is_empty());
    }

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
