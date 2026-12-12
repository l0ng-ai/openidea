use super::*;
use std::path::PathBuf;

pub(in crate::ops) struct Scope {
    pub root: PathBuf,
    pub cache: PathBuf,
    pub settings: Settings,
}

pub(in crate::ops) fn scope_for(project: &Project, path: &Path) -> IdeResult<Scope> {
    let workspace = ide_workspace::workspace::Workspace::load(&project.root)?;
    let root = workspace
        .as_ref()
        .and_then(|w| w.projects.iter().filter(|p| path.starts_with(p)).max_by_key(|p| p.components().count()))
        .unwrap_or(&project.root);
    Ok(Scope {
        cache: cache_at(&project.root, &project.build_cache_dir(), root),
        settings: if root == &project.root {
            project.settings.effective()
        } else {
            project.settings.for_project(root).effective()
        },
        root: root.clone(),
    })
}

pub(super) fn cache_at(window_root: &Path, cache: &Path, root: &Path) -> PathBuf {
    if root == window_root { cache.to_owned() } else { cache.join(crate::project::project_key(root)) }
}

pub(super) fn scopes(project: &Project, config: &Path) -> IdeResult<Vec<Scope>> {
    scopes_at(&project.root, &project.build_cache_dir(), config, project.settings.effective())
}

fn scopes_at(root: &Path, cache: &Path, config: &Path, settings: Settings) -> IdeResult<Vec<Scope>> {
    let window_root = root;
    Ok(match ide_workspace::workspace::Workspace::load(root)? {
        Some(workspace) => workspace
            .projects
            .into_iter()
            .filter(|p| p.is_dir())
            .map(|root| Scope {
                cache: cache_at(window_root, cache, &root),
                settings: ide_workspace::SettingsStore::load(config, Some(&root)).effective(),
                root,
            })
            .collect(),
        None => vec![Scope { root: root.to_owned(), cache: cache.to_owned(), settings }],
    })
}

fn absolute(root: &Path, path: &str) -> String {
    let path = if path.is_empty() { root.to_owned() } else { root.join(path) };
    ide_core::ipc_path::to_ipc(&path)
}

pub(super) fn load_scopes(root: &Path, scopes: &[Scope]) -> BuildModel {
    let mut combined = BuildModel::default();
    for scope in scopes {
        let mut model = load(&scope.root, &scope.cache, &scope.settings);
        if scopes.len() == 1 && scope.root == root {
            return model;
        }
        let current = model.maven.as_ref().is_some_and(|m| m.synced_at.is_some() && !m.stale && m.sync_error.is_none());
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
                    if let Some(error) = maven.sync_error {
                        all.sync_error = Some(match all.sync_error.take() {
                            Some(previous) => format!("{previous}\n{error}"),
                            None => error,
                        });
                    }
                }
            }
        }
        if current && let Some(maven) = &mut combined.maven {
            maven.current_roots.get_or_insert_default().push(ide_core::ipc_path::to_ipc(&scope.root));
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
    if let Some(maven) = &mut combined.maven
        && maven.synced_at.is_some()
    {
        maven.current_roots = None;
    }
    combined
}

pub(super) fn load_project(project: &Project, config: &Path) -> IdeResult<BuildModel> {
    Ok(load_scopes(&project.root, &scopes(project, config)?))
}

pub(super) fn selected(scope: &Scope, window_root: &Path, tool: BuildTool, dir: Option<&str>) -> bool {
    let Some(dir) = dir else { return true };
    match tool {
        BuildTool::Maven => scope.root == Path::new(dir),
        BuildTool::Gradle => load(&scope.root, &scope.cache, &scope.settings)
            .gradle
            .iter()
            .any(|g| window_root.join(dir) == scope.root.join(&g.dir)),
    }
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
    fn attached_primary_keeps_its_cache_and_combines_build_models() {
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("primary");
        let other = base.join("other");
        for path in [&root, &other] {
            std::fs::create_dir(path).unwrap();
            std::fs::write(path.join("pom.xml"), "<project><artifactId>app</artifactId></project>").unwrap();
        }
        let cache = base.join("cache");
        ide_build::save_maven_profiles(&cache, &["kept".into()]).unwrap();
        ide_workspace::workspace::Workspace::attach(&root, "Primary", vec![root.clone(), other.clone()]).unwrap();
        let scopes = scopes_at(&root, &cache, &base.join("config"), Settings::default()).unwrap();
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
        let base = dunce::canonicalize(temp.path()).unwrap();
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
        let scopes = scopes_at(&workspace, &cache, &config, Settings::default()).unwrap();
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
        let standalone = scopes_at(&members[0], &cache, &config, Settings::default()).unwrap();
        assert_eq!(load_scopes(&members[0], &standalone), load(&members[0], &cache, &Settings::default()));
        ide_workspace::workspace::Workspace::save(&workspace, "Workspace", vec![members[1].clone()], false).unwrap();
        let scopes = scopes_at(&workspace, &cache, &config, Settings::default()).unwrap();
        let model = load_scopes(&workspace, &scopes);
        assert_eq!(model.maven.unwrap().projects.len(), 1);
        assert!(model.gradle.is_empty());
        std::fs::remove_dir_all(&members[1]).unwrap();
        let scopes = scopes_at(&workspace, &cache, &config, Settings::default()).unwrap();
        assert_eq!(load_scopes(&workspace, &scopes), BuildModel::default());
    }

    #[cfg(unix)]
    #[test]
    fn a_partial_workspace_only_marks_successful_current_members_as_cached() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        let root = base.join("workspace");
        let launcher = base.join("mvn");
        std::fs::write(&launcher, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let options =
            SyncOptions { maven_command: Some(launcher.to_string_lossy().into_owned()), ..Default::default() };
        let mut scopes = Vec::new();
        for name in ["fresh", "stale", "new"] {
            let member = base.join(name);
            let cache = base.join("cache").join(name);
            std::fs::create_dir_all(&member).unwrap();
            let pom = member.join("pom.xml");
            std::fs::write(&pom, "<project><artifactId>app</artifactId></project>").unwrap();
            if name != "new" {
                ide_build::sync_maven(&member, &cache, &options, &ide_core::CancellationToken::new(), &|_| {}).unwrap();
            }
            if name == "stale" {
                std::fs::write(pom, "<project><artifactId>edited</artifactId></project>").unwrap();
            }
            scopes.push(Scope { root: member, cache, settings: Settings::default() });
        }
        let model = load_scopes(&root, &scopes).maven.unwrap();
        assert!(model.synced_at.is_none() && model.stale);
        assert_eq!(model.current_roots, Some(vec![absolute(&scopes[0].root, "")]));
        assert_eq!(load_scopes(&root, &scopes[..2]).maven.unwrap().current_roots, None);
    }

    #[test]
    fn reload_keeps_unlinked_modules_out_of_member_language_servers() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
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
        let scope = Scope { root: root.clone(), cache: root.join("cache"), settings };
        let model = load(&scope.root, &scope.cache, &scope.settings);
        assert_eq!(update_files(&root, &[scope], &model, BuildTool::Maven, None), [root.join("enabled/pom.xml")]);
    }
}
