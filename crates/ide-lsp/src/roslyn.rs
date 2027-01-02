//! Roslyn applies a changed `.editorconfig` at once, but reads a new one (as a severity quick fix
//! creates) only when a project reloads. With `--autoLoadProjects` it loads the solution or the
//! projects below its root, not the projects they reference from elsewhere (a sibling folder
//! without a solution file), which are opened for it with `project/open`. So are the projects
//! created after it started, which it neither looks for nor watches. It also writes XML
//! documentation comment stubs, through the Visual Studio protocol extension
//! `textDocument/_vs_onAutoInsert`.

use crate::server::Server;
use crate::{DEFAULT_TIMEOUT, LspManager};
use ide_core::event::LspRefreshKind;
use ide_core::{DocId, IdeEvent, IdeResult, OutlineItem, Pos, SymbolKind, TextEdit};
use lsp_types as lsp;
use serde::Deserialize;
use serde_json::json;
use std::collections::{BTreeSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;

pub(crate) const NAME: &str = "roslyn-language-server";

#[derive(Deserialize)]
struct AutoInsert {
    #[serde(rename = "_vs_textEdit")]
    edit: lsp::TextEdit,
}

impl LspManager {
    /// The stub for the `///` that ends at `pos`, from the declaration below it: a snippet with
    /// `$0` where the caret goes. `None` when there is nothing to document or it already is.
    pub async fn doc_comment_stub(
        &self,
        doc: DocId,
        pos: Pos,
        tab_size: u32,
        insert_spaces: bool,
    ) -> IdeResult<Option<TextEdit>> {
        let (snap, targets) =
            self.doc_targets(doc, "documentation comments", |c| c.has("_vs_onAutoInsertProvider")).await?;
        let t = &targets[0];
        let params = json!({
            "_vs_textDocument": snap.ident(),
            "_vs_position": snap.position(t, pos),
            "_vs_ch": "/",
            "_vs_options": { "tabSize": tab_size, "insertSpaces": insert_spaces },
        });
        let reply: Option<AutoInsert> =
            self.call(t, "textDocument/_vs_onAutoInsert", params, None, DEFAULT_TIMEOUT).await?;
        let Some(reply) = reply else { return Ok(None) };
        let mut edit = self.conv(t.enc()).text_edit(&snap.path, reply.edit);
        // Roslyn writes `<summary>` alone for a property; its symbols say that this is one.
        let summary_only = !["<param ", "<typeparam ", "<returns>"].iter().any(|tag| edit.new_text.contains(tag));
        if summary_only
            && let Ok(Some(symbols)) = self.document_symbols(doc).await
            && next_symbol(&symbols, pos).is_some_and(|s| s.kind == SymbolKind::Property)
        {
            add_value_tag(&mut edit.new_text);
        }
        Ok(Some(edit))
    }

    /// Called on Roslyn's `workspace/projectInitializationComplete`: marks workspace projects
    /// loaded (even if the notification arrives before `mark_ready`) and refreshes deferred
    /// background diagnostics, inlay hints, code lenses, and semantic tokens.
    pub(crate) fn on_roslyn_projects_loaded(&self, server: Arc<Server>, generation: u64) {
        let Some(run) = server.initialized_gen(generation) else { return };
        if run.roslyn_projects_loaded.swap(true, Ordering::AcqRel) {
            return;
        }
        if server.running_gen(generation).is_some() {
            self.refresh_pulled_diagnostics(&server);
            for kind in [LspRefreshKind::InlayHints, LspRefreshKind::CodeLens, LspRefreshKind::SemanticTokens] {
                self.sink.emit(IdeEvent::LspRefresh { server: server.id, kind });
            }
        }
    }
}

/// The declaration named first after `pos`: the one a comment ending there documents.
fn next_symbol(items: &[OutlineItem], pos: Pos) -> Option<&OutlineItem> {
    items
        .iter()
        .flat_map(|s| [Some(s).filter(|s| s.selection_range.start >= pos), next_symbol(&s.children, pos)])
        .flatten()
        .min_by_key(|s| s.selection_range.start)
}

/// `/// <value></value>` below the summary, indented like it.
fn add_value_tag(stub: &mut String) {
    const END: &str = "</summary>";
    let Some(end) = stub.find(END) else { return };
    let line = &stub[stub[..end].rfind('\n').map_or(0, |i| i + 1)..end];
    let Some((indent, _)) = line.split_once("///") else { return };
    let tag = format!("\n{indent}/// <value></value>");
    stub.insert_str(end + END.len(), &tag);
}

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
    path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| {
        ["csproj", "fsproj", "vbproj"].iter().any(|project_ext| ext.eq_ignore_ascii_case(project_ext))
    })
}

pub(crate) fn is_roslyn_project(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ["csproj", "vbproj"].iter().any(|project_ext| ext.eq_ignore_ascii_case(project_ext)))
}

fn is_solution(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ["sln", "slnx"].iter().any(|solution_ext| ext.eq_ignore_ascii_case(solution_ext)))
}

fn is_canonical_workspace_file(path: &Path) -> bool {
    if !(is_solution(path) || is_roslyn_project(path)) {
        return false;
    }
    ide_core::canonicalize(path)
        .ok()
        .is_some_and(|real| (is_solution(&real) || is_roslyn_project(&real)) && real.is_file())
}

/// Whether `root` directly holds a solution or C#/VB MSBuild project (including gitignored
/// Unity-generated `.slnx`/`.sln`/`.csproj` files and symlinks).
fn root_has_workspace_projects(root: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(root) else { return false };
    entries.flatten().any(|entry| is_canonical_workspace_file(&entry.path()))
}

pub(crate) fn is_project_file(path: &Path) -> bool {
    is_project(path) && path.is_file()
}

fn canonical_project(path: &Path) -> Option<PathBuf> {
    if !is_project(path) {
        return None;
    }
    let real = ide_core::canonicalize(path).ok()?;
    (is_project(&real) && real.is_file()).then_some(real)
}

const MAX_ROOT_PROJECTS: usize = 1024;
const MAX_REFERENCED_PROJECTS: usize = 256;
const MAX_REFERENCE_DEPTH: usize = 16;
const MAX_PROJECT_BYTES: u64 = 1024 * 1024;

#[derive(Default)]
pub(crate) struct StartupProjects {
    /// Projects outside `root` referenced unconditionally from projects under `root`.
    pub outside: Vec<PathBuf>,
    /// Projects under `root` whose references could not all be resolved yet.
    pub unresolved: BTreeSet<PathBuf>,
    /// Whether `root` holds at least one `.sln`/`.slnx`/`.csproj`/`.vbproj` (at root, including
    /// gitignored Unity files, or in a non-ignored subdirectory).
    pub has_workspace_projects: bool,
}

/// Discovers literal, unconditional references outside `root`, without evaluating MSBuild,
/// and notes whether Roslyn has workspace solutions/projects below `root`.
pub(crate) fn startup_projects(root: &Path) -> StartupProjects {
    let Ok(root) = ide_core::canonicalize(root) else { return StartupProjects::default() };
    // Only projects with unresolved references can need a reload when a new project appears.
    let mut unresolved = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut queue = VecDeque::new();
    let mut has_workspace_projects = root_has_workspace_projects(&root);
    for entry in ignore::WalkBuilder::new(&root).build().flatten() {
        let path = entry.path();
        if !has_workspace_projects && is_canonical_workspace_file(path) {
            has_workspace_projects = true;
        }
        if let Some(project) = canonical_project(path).filter(|path| path.starts_with(&root))
            && seen.insert(project.clone())
        {
            queue.push_back((project, 0));
            if queue.len() == MAX_ROOT_PROJECTS {
                break;
            }
        }
    }
    let limit = seen.len() + MAX_REFERENCED_PROJECTS;
    let mut outside = Vec::new();
    while let Some((project, depth)) = queue.pop_front() {
        if depth == MAX_REFERENCE_DEPTH {
            break;
        }
        for include in project_includes(&project).unwrap_or_default() {
            let Some(path) = canonical_project(&include) else {
                unresolved.insert(project.clone());
                continue;
            };
            if seen.insert(path.clone()) {
                if !path.starts_with(&root) {
                    outside.push(path.clone());
                }
                if seen.len() == limit {
                    return StartupProjects { outside, unresolved, has_workspace_projects };
                }
                queue.push_back((path, depth + 1));
            }
        }
    }
    StartupProjects { outside, unresolved, has_workspace_projects }
}

/// The projects below `roots` among the files just created. Git-ignored ones count only directly
/// in a root, where Unity writes them: deeper ones are copies in caches and build output.
pub(crate) fn new_projects(roots: &[PathBuf], created: &[PathBuf], ignored: &[PathBuf]) -> Vec<PathBuf> {
    let mut seen = BTreeSet::new();
    let mut projects = Vec::new();
    for (paths, root_only) in [(created, false), (ignored, true)] {
        let allowed = |p: &Path| {
            roots.iter().any(|root| {
                if root_only {
                    p.parent() == Some(root)
                } else {
                    p.strip_prefix(root).is_ok_and(|rel| !ide_vfs::is_generated_source(rel))
                }
            })
        };
        for path in paths {
            if is_project(path)
                && allowed(path)
                && let Some(project) = canonical_project(path)
                && allowed(&project)
                && seen.insert(project.clone())
            {
                projects.push(project);
            }
        }
    }
    projects
}

/// The projects among `opened` that reference one of `new`.
pub(crate) fn projects_referencing(opened: &BTreeSet<PathBuf>, new: &[PathBuf]) -> Vec<PathBuf> {
    let references_new = |p: &&PathBuf| {
        project_includes(p)
            .is_some_and(|refs| refs.iter().filter_map(|r| canonical_project(r)).any(|r| new.contains(&r)))
    };
    opened.iter().filter(references_new).cloned().collect()
}

/// The project paths that `project` references literally and unconditionally.
fn project_includes(project: &Path) -> Option<Vec<PathBuf>> {
    let dir = project.parent()?;
    let mut text = String::new();
    std::fs::File::open(project).ok()?.take(MAX_PROJECT_BYTES + 1).read_to_string(&mut text).ok()?;
    if text.len() as u64 > MAX_PROJECT_BYTES {
        return None;
    }
    let doc = roxmltree::Document::parse(&text).ok()?;
    let includes = project_references(&doc).into_iter();
    Some(includes.map(|include| dir.join(include.replace('\\', "/"))).filter(|p| is_project(p)).collect())
}

fn project_references<'doc>(doc: &'doc roxmltree::Document<'_>) -> Vec<&'doc str> {
    let project = doc.root_element();
    let ns = project.tag_name().namespace();
    if !project.has_tag_name("Project")
        || !matches!(ns, None | Some("http://schemas.microsoft.com/developer/msbuild/2003"))
        || project.has_attribute("Condition")
    {
        return Vec::new();
    }
    let is_tag = |node: &roxmltree::Node<'_, '_>, name| node.has_tag_name(name) && node.tag_name().namespace() == ns;
    if project.descendants().any(|node| is_tag(&node, "ProjectReference") && node.has_attribute("Remove")) {
        return Vec::new();
    }
    project
        .children()
        .filter(|group| is_tag(group, "ItemGroup") && !group.has_attribute("Condition"))
        .flat_map(|group| group.children())
        .filter(|item| {
            is_tag(item, "ProjectReference") && !item.has_attribute("Condition") && !item.has_attribute("Exclude")
        })
        .filter_map(|item| item.attribute("Include"))
        .flat_map(|value| value.split(';').map(str::trim).filter(|path| !path.is_empty()))
        .filter(|path| !path.contains(['*', '?', '%']) && !path.contains("$(") && !path.contains("@("))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_property_stub_gets_a_value_tag_below_the_summary() {
        let mut stub = " <summary>\n\t/// $0\n\t/// </summary>\n\t/// <exception cref=\"E\"></exception>".to_owned();
        add_value_tag(&mut stub);
        assert_eq!(
            stub,
            " <summary>\n\t/// $0\n\t/// </summary>\n\t/// <value></value>\n\t/// <exception cref=\"E\"></exception>"
        );
    }

    #[test]
    fn follows_literal_sibling_items_but_not_comments_or_conditional_items() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("App");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(
            root.join("App.csproj"),
            r#"<Project><ItemGroup>
                <!-- <ProjectReference Include="../Comment.csproj"/> -->
                <ProjectReference Include="../Disabled.csproj" Condition="'$(Configuration)' == 'Never'"/>
                <ProjectReference Include="../Lib &amp; Co.fsproj"/>
                <ProjectReference Include="../Notes.txt"/>
                </ItemGroup><ItemGroup Condition="'$(TargetFramework)' == 'unknown'">
                <ProjectReference Include="../Conditional.vbproj"/>
                </ItemGroup></Project>"#,
        )
        .unwrap();
        for name in ["Comment.csproj", "Disabled.csproj", "Lib & Co.fsproj", "Conditional.vbproj"] {
            std::fs::write(base.join(name), "<Project />").unwrap();
        }
        std::fs::write(
            base.join("Notes.txt"),
            r#"<Project><ItemGroup><ProjectReference Include="Surprise.csproj"/></ItemGroup></Project>"#,
        )
        .unwrap();
        std::fs::write(base.join("Surprise.csproj"), "<Project />").unwrap();
        assert_eq!(startup_projects(&root).outside, [base.join("Lib & Co.fsproj")]);
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_a_non_project_include_even_if_it_points_to_a_project() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("App");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(
            root.join("App.csproj"),
            r#"<Project><ItemGroup><ProjectReference Include="../Alias.txt"/></ItemGroup></Project>"#,
        )
        .unwrap();
        let real = base.join("Lib.csproj");
        std::fs::write(&real, "<Project />").unwrap();
        std::os::unix::fs::symlink(real, base.join("Alias.txt")).unwrap();
        assert!(startup_projects(&root).outside.is_empty());
    }

    #[test]
    fn stops_at_the_reference_depth_limit() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("App");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(
            root.join("App.csproj"),
            r#"<Project><ItemGroup><ProjectReference Include="../Level1.csproj"/></ItemGroup></Project>"#,
        )
        .unwrap();
        for level in 1..=MAX_REFERENCE_DEPTH + 1 {
            std::fs::write(
                base.join(format!("Level{level}.csproj")),
                format!(
                    r#"<Project><ItemGroup><ProjectReference Include="Level{}.csproj"/></ItemGroup></Project>"#,
                    level + 1,
                ),
            )
            .unwrap();
        }
        let found = startup_projects(&root).outside;
        assert_eq!(found.len(), MAX_REFERENCE_DEPTH);
        assert_eq!(found.last(), Some(&base.join(format!("Level{MAX_REFERENCE_DEPTH}.csproj"))));
    }

    #[test]
    fn projects_referenced_from_outside_the_root_are_found_through_each_other() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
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
        let mut found = startup_projects(&base.join("App")).outside;
        found.sort();
        assert_eq!(found, [base.join("Core/Core.csproj"), base.join("Lib/Lib.csproj")]);
        assert!(startup_projects(&base).outside.is_empty());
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

    #[test]
    fn detects_workspace_solution_or_project_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(!startup_projects(root).has_workspace_projects);
        std::fs::write(root.join("Program.cs"), "").unwrap();
        std::fs::write(root.join("Tool.fsproj"), "<Project />").unwrap();
        assert!(!startup_projects(root).has_workspace_projects, ".fsproj alone is not loaded by Roslyn");

        // Subdirectory .csproj (e.g. root anchored by global.json).
        std::fs::create_dir_all(root.join("src/App")).unwrap();
        std::fs::write(root.join("src/App/App.csproj"), "<Project />").unwrap();
        assert!(startup_projects(root).has_workspace_projects);
        std::fs::remove_dir_all(root.join("src")).unwrap();

        // Gitignored Unity-generated .slnx at root is still detected.
        std::fs::write(root.join(".gitignore"), "*.slnx\n*.csproj\n").unwrap();
        std::fs::write(root.join("Game.slnx"), "<Solution />").unwrap();
        assert!(startup_projects(root).has_workspace_projects);
        std::fs::remove_file(root.join("Game.slnx")).unwrap();
        std::fs::write(root.join("Assembly-CSharp.csproj"), "<Project />").unwrap();
        assert!(startup_projects(root).has_workspace_projects);
    }
}
