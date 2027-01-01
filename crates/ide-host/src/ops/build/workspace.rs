use super::*;
use ide_build::maven::{OpenParents, ProfileActivation, parent_candidates};
use ide_workspace::ProjectSettingsReader;
use std::path::PathBuf;

pub(crate) struct Scope {
    pub root: PathBuf,
    pub cache: PathBuf,
    pub settings: Settings,
    /// The projects of its window. Every load of the project needs them: one that finds other
    /// parent POMs than its last sync takes that for out of date.
    pub others: Arc<OpenParents>,
}

impl Scope {
    /// A project with no other one in its window.
    pub fn alone(root: PathBuf, cache: PathBuf, settings: Settings) -> Self {
        Self { root, cache, settings, others: Default::default() }
    }
}

/// The projects of the window at `root`, which can have each other's parent POMs. `cache` is the
/// window's.
pub(crate) fn open_parents(root: &Path, cache: &Path, mut settings: ProjectSettingsReader) -> Arc<OpenParents> {
    let (window_root, cache) = (root.to_owned(), cache.to_owned());
    Arc::new(OpenParents::for_scope(window_root.clone(), cache.clone(), move || {
        let Ok(Some(workspace)) = ide_workspace::workspace::Workspace::load(&window_root) else { return Vec::new() };
        let mut parents = |root: &Path| {
            let settings = settings.effective_if_readable(root)?;
            let maven = &settings.languages.java.maven;
            let profiles = ide_build::maven_profiles(&cache_at(&window_root, &cache, root));
            let activation = ProfileActivation::new(root, maven, &profiles, maven_jdk_version(root, &settings));
            Some(parent_candidates(root, maven, &activation, skip_build_dir(root, &settings)))
        };
        let projects = workspace.projects.into_iter().filter(|p| p.is_dir());
        projects.map(|root| (root.clone(), parents(&root).unwrap_or_default())).collect()
    }))
}

pub(in crate::ops) fn scope_for(project: &Project, path: &Path) -> IdeResult<Scope> {
    let workspace = ide_workspace::workspace::Workspace::load(&project.root)?;
    Ok(scope_at(project, workspace.as_ref().and_then(|w| member_of(&w.projects, path)).unwrap_or(&project.root)))
}

/// An alternate POM can be linked by a member that does not contain its directory.
pub(in crate::ops) fn scope_for_linked_pom(project: &Project, path: &Path) -> IdeResult<Scope> {
    let scope = scope_for(project, path)?;
    let linked = |scope: &Scope| {
        ide_build::maven::normalize_linked_poms(&scope.root, &scope.settings.languages.java.maven.linked_projects)
            .iter()
            .any(|pom| scope.root.join(pom) == path)
    };
    if linked(&scope) {
        return Ok(scope);
    }
    let workspace = ide_workspace::workspace::Workspace::load(&project.root)?;
    Ok(workspace
        .into_iter()
        .flat_map(|workspace| workspace.projects)
        .filter(|root| *root != scope.root)
        .map(|root| scope_at(project, &root))
        .find(linked)
        .unwrap_or(scope))
}

/// [`scope_for`] a POM or a resource it configures. The window's own when `path` and the file it
/// leads to (through `..` or a symlink) are in different projects, or the workspace can't be read.
pub(in crate::ops) fn pom_scope(project: &Project, path: &Path) -> Scope {
    let workspace = ide_workspace::workspace::Workspace::load(&project.root).ok().flatten();
    let member = workspace.as_ref().and_then(|w| {
        let real = ide_core::canonicalize(path).ok()?;
        member_of(&w.projects, path).filter(|member| member_of(&w.projects, &real) == Some(*member))
    });
    scope_at(project, member.unwrap_or(&project.root))
}

/// The folder Maven runs in for the POM at `path`: that of the Maven project owning it in the last
/// build model, else the folder of `scope`.
pub(in crate::ops) fn maven_dir(project: &Project, scope: &Scope, path: &Path) -> PathBuf {
    project.maven_dirs.read().get(&scope.root, path).unwrap_or(&scope.root).clone()
}

fn member_of<'a>(members: &'a [PathBuf], path: &Path) -> Option<&'a PathBuf> {
    members.iter().filter(|p| path.starts_with(p)).max_by_key(|p| p.components().count())
}

/// The scope of the window's own folder.
pub(crate) fn window_scope(project: &Project) -> Scope {
    scope_at(project, &project.root)
}

fn scope_at(project: &Project, root: &PathBuf) -> Scope {
    Scope {
        cache: cache_at(&project.root, &project.build_cache_dir(), root),
        settings: if root == &project.root {
            project.settings.effective()
        } else {
            project.settings.effective_for(root)
        },
        others: open_parents(&project.root, &project.build_cache_dir(), project.settings.reader()),
        root: root.clone(),
    }
}

pub(crate) fn cache_at(window_root: &Path, cache: &Path, root: &Path) -> PathBuf {
    if root == window_root { cache.to_owned() } else { cache.join(crate::project::project_key(root)) }
}

pub(in crate::ops) fn scopes(project: &Project, config: &Path) -> IdeResult<Vec<Scope>> {
    scopes_in(&project.root, &project.build_cache_dir(), config, project.settings.effective())
}

/// [`scopes`] of the window at `root`, for callers that hold no [`Project`].
pub(in crate::ops) fn scopes_in(root: &Path, cache: &Path, config: &Path, settings: Settings) -> IdeResult<Vec<Scope>> {
    let mut reader = ProjectSettingsReader::new(config);
    let others = open_parents(root, cache, ProjectSettingsReader::new(config));
    scopes_at(root, cache, settings, others, |_| true, |root| reader.effective(root))
}

/// The [`scopes`] a reload of `dir` runs ([`selected`]), without reading the settings of the
/// Maven members it doesn't pick.
pub(super) fn selected_scopes(
    project: &Project,
    config: &Path,
    tool: BuildTool,
    dir: Option<&str>,
) -> IdeResult<Vec<Scope>> {
    let mut reader = ProjectSettingsReader::new(config);
    let (root, cache, settings) = (&project.root, project.build_cache_dir(), project.settings.effective());
    let others = open_parents(root, &cache, ProjectSettingsReader::new(config));
    selected_scopes_at(root, &cache, settings, others, tool, dir, |root| reader.effective(root))
}

fn selected_scopes_at(
    root: &Path,
    cache: &Path,
    settings: Settings,
    others: Arc<OpenParents>,
    tool: BuildTool,
    dir: Option<&str>,
    member_settings: impl FnMut(&Path) -> Settings,
) -> IdeResult<Vec<Scope>> {
    // A Maven member is picked by its folder alone; a Gradle build needs the member's model.
    let candidate = |member: &Path| tool != BuildTool::Maven || dir.is_none_or(|dir| maven_selected(member, dir));
    let scopes = scopes_at(root, cache, settings, others, candidate, member_settings)?;
    Ok(scopes.into_iter().filter(|scope| selected(scope, root, tool, dir)).collect())
}

/// The window's own scope, or its workspace's members that pass `candidate`, each with
/// `member_settings` of its folder.
fn scopes_at(
    root: &Path,
    cache: &Path,
    settings: Settings,
    others: Arc<OpenParents>,
    candidate: impl Fn(&Path) -> bool,
    mut member_settings: impl FnMut(&Path) -> Settings,
) -> IdeResult<Vec<Scope>> {
    let window_root = root;
    Ok(match ide_workspace::workspace::Workspace::load(root)? {
        Some(workspace) => workspace
            .projects
            .into_iter()
            .filter(|p| p.is_dir() && candidate(p))
            .map(|root| Scope {
                cache: cache_at(window_root, cache, &root),
                settings: member_settings(&root),
                others: others.clone(),
                root,
            })
            .collect(),
        None => vec![Scope { root: root.to_owned(), cache: cache.to_owned(), settings, others }],
    })
}

pub(super) fn absolute(root: &Path, path: &str) -> String {
    let path = if path.is_empty() { root.to_owned() } else { root.join(path) };
    ide_core::ipc_path::to_ipc(&path)
}

/// The hashed build files changed since the last sync.
fn maven_changed(maven: &ide_build::MavenModel) -> bool {
    maven.stale
}

fn needs_maven_reload(maven: &ide_build::MavenModel) -> bool {
    maven.stale || maven.sync_error.is_some() || maven.untracked_inputs
}

pub(super) fn load_scopes(root: &Path, scopes: &[Scope]) -> BuildModel {
    load_scopes_with(root, scopes, load)
}

/// [`load_scopes`] with each member's model from `load`.
pub(super) fn load_scopes_with(root: &Path, scopes: &[Scope], load: impl Fn(&Scope) -> BuildModel) -> BuildModel {
    let mut combined = BuildModel::default();
    for scope in scopes {
        let mut model = load(scope);
        if scopes.len() == 1 && scope.root == root {
            return model;
        }
        if scope.root != root
            && let Some(maven) = &mut model.maven
        {
            let owner = ide_core::ipc_path::to_ipc(&scope.root);
            for p in &mut maven.projects {
                p.project_root = Some(owner.clone());
                p.pom = absolute(&scope.root, &p.pom);
                p.dir = absolute(&scope.root, &p.dir);
                for module in &mut p.modules {
                    *module = absolute(&scope.root, module);
                }
            }
            for profile in &mut maven.profiles {
                profile.project_root = Some(owner.clone());
            }
        }
        if let Some(maven) = model.maven {
            let reload = maven.synced_at.is_some() && needs_maven_reload(&maven);
            let changed = maven.synced_at.is_some() && maven_changed(&maven);
            match &mut combined.maven {
                None => combined.maven = Some(maven),
                Some(all) => {
                    all.projects.extend(maven.projects);
                    all.profiles.extend(maven.profiles);
                    all.synced_at = match (all.synced_at, maven.synced_at) {
                        (Some(a), Some(b)) => Some(a.min(b)),
                        _ => None,
                    };
                    all.stale |= maven.stale;
                    all.missing_poms.extend(maven.missing_poms);
                    if let Some(error) = maven.sync_error {
                        all.sync_error = Some(match all.sync_error.take() {
                            Some(previous) => format!("{previous}\n{error}"),
                            None => error,
                        });
                    }
                }
            }
            if let Some(all) = &mut combined.maven {
                let owner = ide_core::ipc_path::to_ipc(&scope.root);
                if changed {
                    all.changed_roots.get_or_insert_default().push(owner.clone());
                }
                if reload {
                    all.stale_roots.get_or_insert_default().push(owner);
                }
            }
        }
        for g in model.gradle.iter_mut().filter(|_| scope.root != root) {
            g.dir = absolute(&scope.root, &g.dir);
            for p in &mut g.projects {
                p.dir = absolute(&scope.root, &p.dir);
                p.build_file = p.build_file.as_ref().map(|f| absolute(&scope.root, f));
            }
        }
        combined.gradle.extend(model.gradle);
        for b in model.sbt.iter_mut().filter(|_| scope.root != root) {
            b.dir = absolute(&scope.root, &b.dir);
        }
        combined.sbt.extend(model.sbt);
    }
    if let Some(maven) = &mut combined.maven {
        ide_build::drop_own_missing_poms(maven);
    }
    combined
}

pub(super) fn load_project(project: &Project, config: &Path) -> IdeResult<BuildModel> {
    Ok(load_scopes(&project.root, &scopes(project, config)?))
}

pub(super) fn selected(scope: &Scope, window_root: &Path, tool: BuildTool, dir: Option<&str>) -> bool {
    let Some(dir) = dir else { return true };
    match tool {
        BuildTool::Maven => maven_selected(&scope.root, dir),
        BuildTool::Gradle => load(scope).gradle.iter().any(|g| window_root.join(dir) == scope.root.join(&g.dir)),
    }
}

fn maven_selected(member: &Path, dir: &str) -> bool {
    member == Path::new(dir)
}

/// Build files select their member's language server, including independent nested builds.
/// `dir` keeps those of the build a reload selected, as [`selected`] does (all when `None`).
pub(super) fn update_files(
    root: &Path,
    scopes: &[Scope],
    model: &BuildModel,
    tool: BuildTool,
    dir: Option<&str>,
) -> Vec<PathBuf> {
    let mut files = Vec::new();
    match tool {
        BuildTool::Maven => {
            for scope in scopes.iter().filter(|scope| selected(scope, root, tool, dir)) {
                // A reactor with unlinked modules must not be imported as a whole again.
                let imported = crate::project::jdtls_maven_import(&scope.root, &scope.settings).1;
                let paths: Vec<_> = match imported {
                    Some(uris) => uris
                        .iter()
                        .filter_map(|u| ide_lsp::uri_to_path(u))
                        .filter(|p| p.file_name().is_some_and(|n| n == "pom.xml"))
                        .collect(),
                    None => model
                        .maven
                        .iter()
                        .flat_map(|m| &m.projects)
                        .filter(|p| match &p.project_root {
                            Some(owner) => Path::new(owner) == scope.root,
                            // The window's own projects: for a reload of one member, only that one's.
                            None => dir.is_none() || scope.root == root,
                        })
                        .map(|p| root.join(&p.pom))
                        .collect(),
                };
                for path in paths {
                    if !files.contains(&path) {
                        files.push(path);
                    }
                }
            }
        }
        BuildTool::Gradle => {
            for file in model
                .gradle
                .iter()
                .filter(|g| dir.is_none_or(|dir| root.join(dir) == root.join(&g.dir)))
                .flat_map(|g| &g.projects)
                .filter_map(|p| p.build_file.as_ref())
            {
                let path = root.join(file);
                if !files.contains(&path) {
                    files.push(path);
                }
            }
        }
    }
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_reload_uses_the_actual_parent_even_with_matching_local_coordinates() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let other = tmp.path().join("other");
        std::fs::create_dir_all(root.join("child")).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let parent = "<project><groupId>g</groupId><artifactId>parent</artifactId><packaging>pom</packaging>";
        std::fs::write(
            root.join("pom.xml"),
            format!("{parent}<version>2</version><modules><module>child</module></modules></project>"),
        )
        .unwrap();
        std::fs::write(other.join("pom.xml"), format!("{parent}<version>1</version></project>")).unwrap();
        std::fs::write(
            root.join("child/pom.xml"),
            "<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version>\
             <relativePath>../../other/pom.xml</relativePath></parent><artifactId>child</artifactId></project>",
        )
        .unwrap();
        let maven = ide_build::maven::load(&root);
        assert_eq!(maven.projects.len(), 2);
        // Maven reads that parent, so the sync hash covers it.
        assert!(!needs_maven_reload(&maven));
        // Of another version, Maven takes the parent from the repository instead.
        std::fs::write(
            root.join("child/pom.xml"),
            "<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>3</version>\
             <relativePath>../../other/pom.xml</relativePath></parent><artifactId>child</artifactId></project>",
        )
        .unwrap();
        assert!(needs_maven_reload(&ide_build::maven::load(&root)));
    }

    #[test]
    fn external_reload_keeps_a_member_whose_parent_comes_from_the_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        std::fs::create_dir_all(root.join("child")).unwrap();
        // The reactor root has the parent's coordinates but another version, so Maven reads the
        // declared parent from the local repository.
        std::fs::write(
            root.join("pom.xml"),
            "<project><groupId>g</groupId><artifactId>parent</artifactId><version>2</version>\
             <packaging>pom</packaging><modules><module>child</module></modules></project>",
        )
        .unwrap();
        std::fs::write(
            root.join("child/pom.xml"),
            "<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version></parent>\
             <artifactId>child</artifactId></project>",
        )
        .unwrap();
        let maven = ide_build::maven::load(&root);
        assert!(needs_maven_reload(&maven));
        // Listed for an input the hash can't see: a follow-up reload doesn't repeat it.
        assert!(!maven_changed(&maven));
        // Without the mismatch, every input is a hashed reactor POM.
        std::fs::write(
            root.join("child/pom.xml"),
            "<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>2</version></parent>\
             <artifactId>child</artifactId></project>",
        )
        .unwrap();
        assert!(!needs_maven_reload(&ide_build::maven::load(&root)));
    }

    #[test]
    fn external_reload_skips_a_reactor_made_only_of_its_own_poms() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        std::fs::create_dir_all(root.join("child")).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            "<project><groupId>g</groupId><artifactId>parent</artifactId><version>1</version>\
             <packaging>pom</packaging><modules><module>child</module></modules></project>",
        )
        .unwrap();
        std::fs::write(
            root.join("child/pom.xml"),
            "<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version></parent>\
             <artifactId>child</artifactId></project>",
        )
        .unwrap();
        let maven = ide_build::maven::load(&root);
        assert_eq!(maven.projects.len(), 2);
        assert!(!needs_maven_reload(&maven));
    }

    #[test]
    fn external_reload_keeps_stale_and_failed_members() {
        let mut model = ide_build::MavenModel::default();
        assert!(!needs_maven_reload(&model));
        model.stale = true;
        assert!(needs_maven_reload(&model) && maven_changed(&model));
        model.stale = false;
        model.sync_error = Some("failed".into());
        assert!(needs_maven_reload(&model) && !maven_changed(&model));
    }

    #[test]
    fn a_missing_pom_does_not_list_its_member_for_reload() {
        let scopes: Vec<_> = ["/ws/a", "/ws/b"]
            .map(|root| Scope::alone(root.into(), Path::new(root).join("cache"), Settings::default()))
            .into();
        let combined = load_scopes_with(Path::new("/ws"), &scopes, |scope| {
            let name = scope.root.file_name().unwrap().to_str().unwrap();
            let project = ide_build::MavenProject {
                group_id: "g".into(),
                artifact_id: name.into(),
                version: "1".into(),
                ..Default::default()
            };
            let missing =
                |dependency: &str| ide_build::MissingPom { dependency: dependency.into(), modules: vec![name.into()] };
            // `b` was never installed, so Maven doesn't find it for `a`.
            let missing_poms = if name == "a" { vec![missing("g:b:1"), missing("x:lib:9")] } else { Vec::new() };
            let mut maven = ide_build::MavenModel::default();
            (maven.projects, maven.synced_at, maven.missing_poms) = (vec![project], Some(1.0), missing_poms);
            BuildModel { maven: Some(maven), ..Default::default() }
        });
        let maven = combined.maven.unwrap();
        assert_eq!(maven.missing_poms.iter().map(|m| &*m.dependency).collect::<Vec<_>>(), ["x:lib:9"]);
        assert!(maven.sync_error.is_none() && maven.stale_roots.is_none() && maven.changed_roots.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn a_member_is_selected_by_its_ipc_path() {
        for path in [r"C:\ws\app", r"\\server\share\ws\app"] {
            let member = Path::new(path);
            assert!(maven_selected(member, &ide_core::ipc_path::to_ipc(member)), "{path}");
        }
    }

    #[test]
    fn attached_primary_keeps_its_cache_and_combines_build_models() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("primary");
        let other = base.join("other");
        for path in [&root, &other] {
            std::fs::create_dir(path).unwrap();
            std::fs::write(path.join("pom.xml"), "<project><artifactId>app</artifactId></project>").unwrap();
        }
        let cache = base.join("cache");
        ide_build::save_maven_profiles(&cache, &["kept".into()]).unwrap();
        ide_workspace::workspace::Workspace::attach(&root, "Primary", vec![root.clone(), other.clone()]).unwrap();
        let scopes = scopes_in(&root, &cache, &base.join("config"), Settings::default()).unwrap();
        assert_eq!(scopes[0].cache, cache);
        assert_eq!(ide_build::maven_profiles(&scopes[0].cache), ["kept"]);
        assert_eq!(scopes[1].cache, cache.join(crate::project::project_key(&other)));
        let model = load_scopes(&root, &scopes);
        let projects = model.maven.unwrap().projects;
        assert_eq!(projects.len(), 2);
        assert_eq!(projects[0].pom, "pom.xml");
        assert_eq!(projects[1].pom, absolute(&other, "pom.xml"));
        let model = load_scopes(&root, &scopes);
        let (primary, attached) = (root.join("pom.xml"), other.join("pom.xml"));
        assert_eq!(update_files(&root, &scopes, &model, BuildTool::Maven, None), [primary.clone(), attached.clone()]);
        let reload = |dir: &Path| update_files(&root, &scopes, &model, BuildTool::Maven, Some(&absolute(dir, "")));
        assert_eq!(reload(&other), [attached]);
        assert_eq!(reload(&root), [primary]);
    }

    #[test]
    fn workspace_models_use_member_settings_paths_and_caches() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let workspace = base.join("workspace");
        let config = base.join("config");
        let cache = base.join("cache");
        let members: Vec<_> = ["first", "second"].into_iter().map(|name| base.join(name)).collect();
        for member in &members {
            std::fs::create_dir_all(member.join("extra")).unwrap();
            std::fs::write(
                member.join("pom.xml"),
                r#"<project><artifactId>app</artifactId>
              <profiles><profile><id>extra</id><modules><module>extra</module></modules></profile></profiles>
            </project>"#,
            )
            .unwrap();
            std::fs::write(member.join("extra/pom.xml"), "<project><artifactId>extra</artifactId></project>").unwrap();
            std::fs::write(member.join("settings.gradle"), "rootProject.name = 'app'").unwrap();
            std::fs::write(member.join("build.gradle"), "").unwrap();
        }
        ide_workspace::workspace::Workspace::save(&workspace, "Workspace", members.clone(), true).unwrap();
        let first_cache = cache.join(crate::project::project_key(&members[0]));
        ide_build::save_maven_profiles(&first_cache, &["extra".into()]).unwrap();
        let settings = ide_workspace::SettingsStore::load(&config, Some(&members[1]));
        settings
            .set(
                ide_workspace::settings::SettingsScope::Project,
                "languages.java.gradle.linkedProjects",
                serde_json::json!([]),
            )
            .unwrap();
        let scopes = scopes_in(&workspace, &cache, &config, Settings::default()).unwrap();
        assert_eq!(scopes[0].cache, first_cache);
        let model = load_scopes(&workspace, &scopes);
        let maven = model.maven.as_ref().unwrap();
        assert_eq!(maven.projects.len(), 3);
        assert_eq!(maven.projects[0].modules, [absolute(&members[0], "extra/pom.xml")]);
        assert!(maven.projects.iter().all(|p| Path::new(&p.pom).is_absolute() && Path::new(&p.dir).is_absolute()));
        assert_eq!(maven.profiles.len(), 2);
        assert_ne!(maven.profiles[0].project_root, maven.profiles[1].project_root);
        let updates = update_files(&workspace, &scopes, &model, BuildTool::Maven, None);
        assert_eq!(updates.len(), 3);
        assert!(updates.iter().all(|p| members.iter().any(|root| p.starts_with(root))));
        let first = absolute(&members[0], "");
        let reloaded = update_files(&workspace, &scopes, &model, BuildTool::Maven, Some(&first));
        assert_eq!(reloaded, [members[0].join("pom.xml"), members[0].join("extra/pom.xml")]);
        let gradle = [members[0].join("build.gradle")];
        assert_eq!(update_files(&workspace, &scopes, &model, BuildTool::Gradle, None), gradle);
        assert_eq!(update_files(&workspace, &scopes, &model, BuildTool::Gradle, Some(&model.gradle[0].dir)), gradle);
        let second = absolute(&members[1], "");
        assert!(update_files(&workspace, &scopes, &model, BuildTool::Gradle, Some(&second)).is_empty());
        assert_eq!(model.gradle.len(), 1);
        assert_eq!(model.gradle[0].dir, absolute(&members[0], ""));
        assert!(selected(&scopes[0], &workspace, BuildTool::Maven, Some(&absolute(&members[0], ""))));
        assert!(!selected(&scopes[1], &workspace, BuildTool::Maven, Some(&absolute(&members[0], ""))));
        assert!(selected(&scopes[0], &workspace, BuildTool::Gradle, Some(&model.gradle[0].dir)));
        assert!(!selected(&scopes[1], &workspace, BuildTool::Gradle, Some(&model.gradle[0].dir)));
        assert_eq!(ide_build::maven_profiles(&scopes[1].cache), Vec::<String>::new());
        let standalone = scopes_in(&members[0], &cache, &config, Settings::default()).unwrap();
        assert_eq!(load_scopes(&members[0], &standalone), load(&standalone[0]));
        ide_workspace::workspace::Workspace::save(&workspace, "Workspace", vec![members[1].clone()], false).unwrap();
        let scopes = scopes_in(&workspace, &cache, &config, Settings::default()).unwrap();
        let model = load_scopes(&workspace, &scopes);
        assert_eq!(model.maven.unwrap().projects.len(), 1);
        assert!(model.gradle.is_empty());
        std::fs::remove_dir_all(&members[1]).unwrap();
        let scopes = scopes_in(&workspace, &cache, &config, Settings::default()).unwrap();
        assert_eq!(load_scopes(&workspace, &scopes), BuildModel::default());
    }

    #[test]
    fn a_maven_reload_of_one_member_reads_only_its_settings() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let workspace = base.join("workspace");
        let members: Vec<_> = ["first", "second"].into_iter().map(|name| base.join(name)).collect();
        for member in &members {
            std::fs::create_dir_all(member).unwrap();
            std::fs::write(member.join("settings.gradle"), "rootProject.name = 'app'").unwrap();
            std::fs::write(member.join("build.gradle"), "").unwrap();
        }
        ide_workspace::workspace::Workspace::save(&workspace, "Workspace", members.clone(), true).unwrap();
        let cache = base.join("cache");
        let reload = |tool, dir: Option<&str>| {
            let mut read = Vec::new();
            let scopes =
                selected_scopes_at(&workspace, &cache, Settings::default(), Default::default(), tool, dir, |root| {
                    read.push(root.to_owned());
                    Settings::default()
                })
                .unwrap();
            (scopes.into_iter().map(|s| s.root).collect::<Vec<_>>(), read)
        };
        let first = absolute(&members[0], "");
        assert_eq!(reload(BuildTool::Maven, Some(&first)), (vec![members[0].clone()], vec![members[0].clone()]));
        assert_eq!(reload(BuildTool::Maven, None), (members.clone(), members.clone()));
        // A Gradle build is found in each member's model, so every member's settings are read.
        assert_eq!(reload(BuildTool::Gradle, Some(&first)), (vec![members[0].clone()], members.clone()));
    }

    #[test]
    fn reload_keeps_unlinked_modules_out_of_member_language_servers() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        for name in ["enabled", "hidden"] {
            std::fs::create_dir(root.join(name)).unwrap();
            std::fs::write(
                root.join(name).join("pom.xml"),
                format!("<project><artifactId>{name}</artifactId></project>"),
            )
            .unwrap();
        }
        std::fs::write(root.join("pom.xml"), "<project><artifactId>parent</artifactId><packaging>pom</packaging><modules><module>enabled</module><module>hidden</module></modules></project>").unwrap();
        let mut settings = Settings::default();
        settings.languages.java.maven.unlinked_projects = vec!["hidden/pom.xml".into()];
        let scope = Scope::alone(root.clone(), root.join("cache"), settings);
        let model = load(&scope);
        assert_eq!(update_files(&root, &[scope], &model, BuildTool::Maven, None), [root.join("enabled/pom.xml")]);
    }
}
