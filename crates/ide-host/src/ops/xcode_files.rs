//! Source files created, renamed or deleted in an Xcode project (#6665 C7). `xcodebuild` compiles
//! only the files a target lists, so a new file in a classic `.xcodeproj` group is silently left
//! out. The IDE does not edit `project.pbxproj`: for XcodeGen / Tuist projects it offers to
//! regenerate the project, and for a classic project it says which new files the project doesn't
//! name, unless the project uses Xcode 16 synchronized folders, which pick new files up themselves.
use crate::Host;
use ide_command::command;
use ide_core::IdeResult;
use serde::Serialize;
use specta::Type;
use std::path::{Path, PathBuf};

/// Source files a target compiles; other files don't make `xcodebuild` miss code.
const SOURCE_EXTENSIONS: [&str; 9] = ["swift", "m", "mm", "h", "c", "cc", "cpp", "hpp", "metal"];

/// What the changed files need in their Xcode project.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum XcodeFileSync {
    /// The project is generated from `project.yml` (`xcodegen`) or `Project.swift` (`tuist`) in `dir`.
    #[serde(rename_all = "camelCase")]
    Generated { dir: PathBuf, tool: String },
    /// `files` (file names) are not named in `project`, a classic `.xcodeproj`.
    #[serde(rename_all = "camelCase")]
    NotInProject { project: PathBuf, files: Vec<String> },
}

fn is_source(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| SOURCE_EXTENSIONS.contains(&e))
}

/// Hidden folders and the bundles themselves are not project sources.
fn is_project_file(path: &Path, root: &Path) -> bool {
    path.strip_prefix(root).is_ok_and(|rel| {
        rel.components().all(|c| {
            let name = c.as_os_str().to_string_lossy();
            !name.starts_with('.') && !name.ends_with(".xcodeproj") && !name.ends_with(".xcworkspace")
        })
    })
}

enum Owner {
    Generated(PathBuf, &'static str),
    Classic(Vec<PathBuf>),
}

/// The nearest folder from `path` up to `root` with a project spec or `.xcodeproj` bundles.
fn owner(path: &Path, root: &Path) -> Option<Owner> {
    let mut dir = path.parent()?;
    loop {
        if dir.join("project.yml").is_file() {
            return Some(Owner::Generated(dir.to_path_buf(), "xcodegen"));
        }
        if dir.join("Project.swift").is_file() {
            return Some(Owner::Generated(dir.to_path_buf(), "tuist"));
        }
        // A local Swift package builds its files from the folder layout, not from a project.
        if dir.join("Package.swift").is_file() {
            return None;
        }
        let mut projects: Vec<PathBuf> = std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|e| e == "xcodeproj") && p.is_dir())
            .collect();
        if !projects.is_empty() {
            projects.sort();
            return Some(Owner::Classic(projects));
        }
        if dir == root {
            return None;
        }
        dir = dir.parent()?;
    }
}

/// Whether `text` names `file` as a whole name (`/* View.swift */`, `path = View.swift;`,
/// `"My View.swift"`), not as the end of another one (`AppView.swift`).
fn names(text: &str, file: &str) -> bool {
    let part_of_name = |c: char| c.is_alphanumeric() || "_-.+".contains(c);
    text.match_indices(file).any(|(at, _)| {
        !text[..at].chars().next_back().is_some_and(part_of_name)
            && !text[at + file.len()..].chars().next().is_some_and(part_of_name)
    })
}

/// What `created` (created or renamed to) and `removed` source files under `root` need; the
/// first Xcode project they belong to wins.
pub fn file_sync(root: &Path, created: &[PathBuf], removed: &[PathBuf]) -> Option<XcodeFileSync> {
    let relevant = |p: &&PathBuf| is_source(p) && is_project_file(p, root);
    let mut classic: Option<(Vec<PathBuf>, Vec<String>)> = None;
    for (path, is_new) in
        created.iter().filter(relevant).map(|p| (p, true)).chain(removed.iter().filter(relevant).map(|p| (p, false)))
    {
        match owner(path, root) {
            Some(Owner::Generated(dir, tool)) => return Some(XcodeFileSync::Generated { dir, tool: tool.into() }),
            // A deleted file is still named in the project; Xcode shows it in red.
            Some(Owner::Classic(projects)) if is_new => {
                let (owner_projects, files) = classic.get_or_insert_with(|| (projects.clone(), Vec::new()));
                if *owner_projects == projects {
                    files.push(path.file_name()?.to_string_lossy().into_owned());
                }
            }
            _ => {}
        }
    }
    let (projects, files) = classic?;
    // Plain string checks on project.pbxproj, no parsing; a project mixing groups and
    // synchronized folders counts as synchronized, as does a name that's taken by another file.
    let texts: Vec<String> =
        projects.iter().filter_map(|p| std::fs::read_to_string(p.join("project.pbxproj")).ok()).collect();
    if texts.is_empty() || texts.iter().any(|t| t.contains("PBXFileSystemSynchronizedRootGroup")) {
        return None;
    }
    let mut files: Vec<String> = files.into_iter().filter(|f| !texts.iter().any(|t| names(t, f))).collect();
    files.sort();
    files.dedup();
    (!files.is_empty()).then(|| XcodeFileSync::NotInProject { project: projects[0].clone(), files })
}

/// What source files created, renamed or deleted in the project need in their Xcode project;
/// `None` when they are in none, or it picks them up itself.
#[command(trust = trusted)]
pub async fn xcode_file_sync(
    host: &Host,
    window: &str,
    created: Vec<PathBuf>,
    removed: Vec<PathBuf>,
) -> IdeResult<Option<XcodeFileSync>> {
    let root = host.project(window)?.root.clone();
    host.blocking(move || Ok(file_sync(&root, &created, &removed))).await
}

ide_command::domain!(xcode_files: xcode_file_sync);

#[cfg(test)]
mod tests {
    use super::*;

    fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (path, text) in files {
            let path = dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        dir
    }

    const CLASSIC: &str = "/* Begin PBXFileReference section */ AppView.swift /* End */";

    #[test]
    fn names_new_sources_a_classic_project_does_not_mention() {
        let dir = project(&[("App.xcodeproj/project.pbxproj", CLASSIC), ("App/AppView.swift", "")]);
        let root = dir.path();
        let created = [
            root.join("App/AppView.swift"),
            root.join("App/New.swift"),
            root.join("App/View.swift"),
            root.join("App/notes.md"),
        ];
        assert_eq!(
            file_sync(root, &created, &[]),
            Some(XcodeFileSync::NotInProject {
                project: root.join("App.xcodeproj"),
                files: vec!["New.swift".into(), "View.swift".into()]
            })
        );
        // Deleting a file needs nothing in a classic project.
        assert_eq!(file_sync(root, &[], &[root.join("App/AppView.swift")]), None);
    }

    #[test]
    fn trusts_synchronized_folders() {
        let text = "/* Begin PBXFileSystemSynchronizedRootGroup section */";
        let dir = project(&[("App.xcodeproj/project.pbxproj", text)]);
        assert_eq!(file_sync(dir.path(), &[dir.path().join("App/New.swift")], &[]), None);
    }

    #[test]
    fn offers_the_generator_of_the_nearest_spec() {
        let dir =
            project(&[("project.yml", ""), ("App.xcodeproj/project.pbxproj", CLASSIC), ("Mod/Project.swift", "")]);
        let root = dir.path();
        let generated = |dir: PathBuf, tool: &str| Some(XcodeFileSync::Generated { dir, tool: tool.into() });
        assert_eq!(file_sync(root, &[], &[root.join("Sources/Old.swift")]), generated(root.into(), "xcodegen"));
        assert_eq!(file_sync(root, &[root.join("Mod/A.m")], &[]), generated(root.join("Mod"), "tuist"));
    }

    #[test]
    fn ignores_files_of_a_local_package_next_to_the_project() {
        let dir = project(&[("App.xcodeproj/project.pbxproj", CLASSIC), ("Packages/Feature/Package.swift", "")]);
        let root = dir.path();
        assert_eq!(file_sync(root, &[root.join("Packages/Feature/Sources/Feature/New.swift")], &[]), None);
        // Files of the app itself are still checked.
        assert!(file_sync(root, &[root.join("App/New.swift")], &[]).is_some());
    }

    #[test]
    fn ignores_files_outside_any_project() {
        let dir = project(&[("App.xcodeproj/project.pbxproj", CLASSIC)]);
        let root = dir.path();
        assert_eq!(file_sync(&root.join("Sub"), &[root.join("Sub/A.swift")], &[]), None);
        assert_eq!(file_sync(root, &[root.join(".build/A.swift"), PathBuf::from("/elsewhere/A.swift")], &[]), None);
    }
}
