//! Resolve Maven dependencies against open projects without persisting user links.
use super::*;
use ide_build::MavenModel;
use workspace::Scope;

type Member = (Scope, BuildModel);
type Gav = (String, String, String);
struct Producer {
    top: PathBuf,
    pom: PathBuf,
    scope: Arc<Scope>,
    java_versions: Arc<Vec<Option<u32>>>,
    // Loading this one reactor in another scope must preserve all of the
    // producer's explicitly linked POMs. Do not propagate unrelated manual
    // links or silently replace them with the consumer's automatic choices.
    manual_links_covered: bool,
}

type Producers = HashMap<Gav, Option<Producer>>;

/// An auto-linked reactor is built in the consumer's context, so never silently
/// override another member's explicit runner/compiler settings. Manual links
/// remain exactly as configured. The module-JDK resolver is currently scoped to
/// the build's initiating module, not the dependency module: be conservative
/// when either scope has a per-module SDK override.
pub(super) fn same_build_context(
    owner: &Scope,
    member: &Scope,
    releases: impl IntoIterator<Item = Option<u32>>,
) -> bool {
    let (a, b) = (&owner.settings, &member.settings);
    let (ma, mb) = (&a.languages.java.maven, &b.languages.java.maven);
    let has_module_sdk =
        |settings: &Settings| settings.project_structure.modules.values().any(|m| !m.jdk.trim().is_empty());
    let mut project_jdks_same = None;
    !ma.delegate_build
        && !mb.delegate_build
        && ma.ignored_compile_goals == mb.ignored_compile_goals
        && a.build.javac_heap_mb == b.build.javac_heap_mb
        && a.build.javac_vm_options == b.build.javac_vm_options
        && a.editor.encodings == b.editor.encodings
        && a.editor.encodings.mappings.is_empty()
        && b.editor.encodings.mappings.is_empty()
        && !has_module_sdk(a)
        && !has_module_sdk(b)
        && releases.into_iter().all(|release| {
            // The Maven environment wins over the project's JDK in jbuild.
            // Compare the selected homes, not the settings strings: e.g. an
            // explicit JDK 25 runner and an inferred JDK 25 are equivalent.
            let env = ide_sdk::apply::maven_build_env(&owner.root, a, release);
            env == ide_sdk::apply::maven_build_env(&member.root, b, release)
                && (!env.is_empty()
                    || *project_jdks_same.get_or_insert_with(|| {
                        ide_sdk::apply::project_jdk(&owner.root, a).map(|sdk| sdk.home)
                            == ide_sdk::apply::project_jdk(&member.root, b).map(|sdk| sdk.home)
                    }))
        })
        && ide_sdk::apply::maven_command(&owner.root, a) == ide_sdk::apply::maven_command(&member.root, b)
        && ide_sdk::apply::maven_options(&owner.root, a) == ide_sdk::apply::maven_options(&member.root, b)
        && ide_sdk::apply::maven_local_repository(&owner.root, a)
            == ide_sdk::apply::maven_local_repository(&member.root, b)
        && ide_build::maven_offline(&owner.cache) == ide_build::maven_offline(&member.cache)
        && ide_build::maven_profiles(&owner.cache) == ide_build::maven_profiles(&member.cache)
}

/// Only a concrete coordinate can safely replace a repository artifact.
fn gav(group: &str, artifact: &str, version: &str) -> Option<Gav> {
    if [group, artifact, version].iter().any(|s| s.is_empty() || s.contains("${"))
        || version.contains(['[', ']', '(', ')'])
        || matches!(version, "LATEST" | "RELEASE")
    {
        return None;
    }
    Some((group.into(), artifact.into(), version.into()))
}

/// Index only locally owned POMs. Repeated coordinates in different projects
/// are ambiguous, even if the workspace happens to list one of them first.
fn producers(members: &[Member]) -> Producers {
    let mut index = HashMap::new();
    for (scope, model) in members {
        let Some(maven) = &model.maven else { continue };
        // Share one immutable copy per member; the index stays stable while
        // connect extends individual scopes with their transient auto-links.
        let producer_scope = Arc::new(Scope {
            root: scope.root.clone(),
            cache: scope.cache.clone(),
            settings: scope.settings.clone(),
            others: scope.others.clone(),
        });
        let root = &scope.root;
        let Ok(canonical_root) = ide_core::canonicalize(root) else { continue };
        let reactors = ide_build::maven::reactor_dirs(maven, root);
        let mut owned = Vec::new();
        let mut non_local_reactors = HashSet::new();
        for p in &maven.projects {
            // The declared model deliberately preserves manually linked POM spellings,
            // including `../sibling/pom.xml`. Path::starts_with is lexical, so only
            // a canonical existing POM and its canonical reactor directory establish
            // local ownership. Index neither aliases nor an escaping reactor subtree.
            let spelling = root.join(&p.pom);
            let dir = reactors.get(&(root.clone(), spelling.clone())).cloned().unwrap_or_else(|| root.clone());
            let canonical_pom = ide_core::canonicalize(&spelling).ok();
            let canonical_dir = ide_core::canonicalize(&dir).ok();
            if let (Some(pom), Some(real_dir)) = (canonical_pom, canonical_dir)
                && pom.starts_with(&canonical_root)
                && real_dir.starts_with(&canonical_root)
                && pom.is_file()
            {
                owned.push((p, pom, dir));
            } else {
                non_local_reactors.insert(dir);
            }
        }
        let tops: HashMap<_, _> =
            owned.iter().filter(|(p, _, _)| !p.aggregated).map(|(_, pom, dir)| (dir.clone(), pom.clone())).collect();
        let by_pom: HashMap<_, _> = owned.iter().map(|(_, pom, dir)| (pom.clone(), dir.clone())).collect();
        let manual_poms: Vec<_> = scope
            .settings
            .languages
            .java
            .maven
            .linked_projects
            .iter()
            .map(|path| ide_core::canonicalize(root.join(path)).ok())
            .collect();
        let mut versions: HashMap<PathBuf, Vec<Option<u32>>> = HashMap::new();
        for (p, _, dir) in &owned {
            versions.entry(dir.clone()).or_default().push(p.java_version);
        }
        let versions: HashMap<_, _> = versions
            .into_iter()
            .map(|(dir, mut releases)| {
                releases.sort_unstable();
                releases.dedup();
                (dir, Arc::new(releases))
            })
            .collect();
        let manual_covered: HashMap<_, _> = versions
            .keys()
            .map(|dir| {
                let covered =
                    manual_poms.iter().all(|path| path.as_ref().is_some_and(|pom| by_pom.get(pom) == Some(dir)));
                (dir.clone(), covered)
            })
            .collect();
        for (p, pom, dir) in owned {
            let Some(key) = gav(&p.group_id, &p.artifact_id, &p.version) else { continue };
            if p.packaging == "pom" || non_local_reactors.contains(&dir) {
                continue;
            }
            let Some(top) = tops.get(&dir) else { continue };
            let Some(java_versions) = versions.get(&dir) else { continue };
            let manual_links_covered = manual_covered.get(&dir).copied().unwrap_or(false);
            index.entry(key).and_modify(|previous| *previous = None).or_insert_with(|| {
                Some(Producer {
                    top: top.clone(),
                    pom,
                    scope: producer_scope.clone(),
                    java_versions: java_versions.clone(),
                    manual_links_covered,
                })
            });
        }
    }
    index
}

/// Respect Maven's resolved tree, including conflict mediation and explicit unlinks.
fn links(
    scope: &Scope,
    model: &MavenModel,
    index: &Producers,
    compatibility: &mut HashMap<PathBuf, bool>,
) -> Vec<String> {
    let settings = &scope.settings.languages.java.maven;
    if !settings.auto_discover || settings.delegate_build {
        return Vec::new();
    }
    // A manual link owns its artifact even when the declared dependency uses another version.
    let existing: HashSet<_> = model.projects.iter().map(|p| (&p.group_id, &p.artifact_id)).collect();
    let canonical_root = ide_core::canonicalize(&scope.root).unwrap_or_else(|_| scope.root.clone());
    let excluded = ide_build::maven::UnlinkedProjects::load(&scope.root, settings);
    let mut links = std::collections::BTreeSet::new();
    let mut pending: Vec<_> = model.projects.iter().flat_map(|p| &p.dependencies).collect();
    while let Some(dep) = pending.pop() {
        if dep.omitted.is_some() || dep.scope == "system" {
            continue;
        }
        pending.extend(&dep.children);
        if !matches!(dep.kind.as_str(), "" | "jar" | "test-jar")
            || dep.classifier.as_deref().is_some_and(|c| !matches!(c, "" | "tests"))
        {
            continue;
        }
        let Some(key) = gav(&dep.group_id, &dep.artifact_id, dep.version.as_deref().unwrap_or_default()) else {
            continue;
        };
        if existing.contains(&(&dep.group_id, &dep.artifact_id)) {
            continue;
        }
        let Some(Some(producer)) = index.get(&key) else { continue };
        let path = ide_core::ipc_path::to_ipc(&producer.top);
        if producer.top.starts_with(&canonical_root)
            || excluded.contains(&path)
            || excluded.contains(&ide_core::ipc_path::to_ipc(&producer.pom))
        {
            continue;
        }
        let compatible = compatibility.entry(producer.top.clone()).or_insert_with(|| {
            // A linked producer with explicit unlinks could otherwise regain
            // its excluded modules when loaded in the consumer's context.
            let compatible = producer.manual_links_covered
                && producer.scope.settings.languages.java.maven.unlinked_projects.is_empty()
                && same_build_context(scope, &producer.scope, producer.java_versions.iter().copied());
            if !compatible {
                tracing::warn!(
                    consumer = %scope.root.display(),
                    producer = %producer.scope.root.display(),
                    "Not auto-linking Maven member with delegated, excluded, manual-linked or incompatible build settings; retaining normal Maven dependency resolution"
                );
            }
            compatible
        });
        if *compatible {
            links.insert(path);
        }
    }
    links.into_iter().collect()
}

/// Read newly linked declarations as well as the original resolved graph.
/// On a cold workspace, App -> A -> B has no cached dependency tree for A;
/// discovering A is not enough to know that B is open. Stop at a fixed point,
/// adding each unique producer top at most once (including cyclic graphs).
fn extend_links(scope: &mut Scope, model: &mut BuildModel, index: &Producers) {
    // Only reused inside the current fixed-point walk. The next build/launch
    // re-reads settings and POMs, including changes outside this IDE.
    let mut compatibility = HashMap::new();
    loop {
        let Some(maven) = &model.maven else { return };
        let mut added = links(scope, maven, index, &mut compatibility);
        added.retain(|pom| !scope.settings.languages.java.maven.linked_projects.contains(pom));
        if added.is_empty() {
            return;
        }
        scope.settings.languages.java.maven.linked_projects.extend(added);
        *model = load_synced(scope);
    }
}

/// Use the same profile, parent and module resolution as an explicit linkedProjects entry.
fn connect(members: &mut [Member], selected: impl Fn(&PathBuf) -> bool) {
    if members.len() < 2 {
        return;
    }
    let index = producers(members);
    for (scope, model) in members {
        if !selected(&scope.root) || !model.gradle.is_empty() {
            continue;
        }
        extend_links(scope, model, &index);
    }
}

/// Load declarations only for unselected producers. They must not become extra menu targets.
pub(super) fn menu_members(
    project: &Project,
    roots: &[PathBuf],
    kind: BuildKind,
    selected: impl Fn(&PathBuf) -> bool,
) -> Vec<Member> {
    let cache = project.build_cache_dir();
    let mut reader = project.settings.reader();
    let others = workspace::open_parents(&project.root, &cache, project.settings.reader());
    let mut members = Vec::new();
    for root in roots {
        if kind == BuildKind::Artifacts && !selected(root) {
            continue;
        }
        let scope = Scope {
            root: root.clone(),
            cache: workspace::cache_at(&project.root, &cache, root),
            settings: reader.effective(root),
            others: others.clone(),
        };
        let model = if selected(root) { load_synced(&scope) } else { load_declared(&scope) };
        members.push((scope, model));
    }
    if kind != BuildKind::Artifacts {
        connect(&mut members, &selected);
        members.retain(|(scope, _)| selected(&scope.root));
    }
    for (scope, model) in &mut members {
        *model = with_maven_sync_options(apply_build_settings(scope, std::mem::take(model)), &scope.cache);
    }
    members
}

/// Run, debug and single-file builds use the same project-local link set as
/// Build Project. Keep the last model of the fixed-point walk and finalize it
/// once, instead of scanning the same POMs again at the launch entry point.
/// An explicitly selected Gradle launch has no Maven auto-link work to do.
pub(in crate::ops) fn scope_and_model(project: &Project, path: &Path, gradle: bool) -> IdeResult<(Scope, BuildModel)> {
    let started = Instant::now();
    let mut scope = workspace::scope_for(project, path)?;
    let scoped = Instant::now();
    let mut model = load_synced(&scope);
    let loaded = Instant::now();
    let (mut producers_ms, mut fixed_point_ms) = (0, 0);
    let settings = &scope.settings.languages.java.maven;
    if !gradle
        && settings.auto_discover
        && !settings.delegate_build
        && model.maven.is_some()
        && model.gradle.is_empty()
        && let Some(ws) = ide_workspace::workspace::Workspace::load(&project.root)?
    {
        let cache = project.build_cache_dir();
        let mut others = Vec::new();
        for root in ws.projects.into_iter().filter(|r| *r != scope.root) {
            let other = Scope {
                cache: workspace::cache_at(&project.root, &cache, &root),
                settings: project.settings.effective_for(&root),
                others: scope.others.clone(),
                root,
            };
            let model = load_declared(&other);
            others.push((other, model));
        }
        let index = producers(&others);
        let indexed = Instant::now();
        producers_ms = indexed.duration_since(loaded).as_millis();
        extend_links(&mut scope, &mut model, &index);
        fixed_point_ms = indexed.elapsed().as_millis();
    }
    let finalizing = Instant::now();
    let model = with_maven_sync_options(apply_build_settings(&scope, model), &scope.cache);
    tracing::debug!(
        scope = %scope.root.display(),
        scope_ms = scoped.duration_since(started).as_millis(),
        initial_model_ms = loaded.duration_since(scoped).as_millis(),
        producers_ms,
        fixed_point_ms,
        final_settings_ms = finalizing.elapsed().as_millis(),
        total_ms = started.elapsed().as_millis(),
        "Workspace build scope and model resolved"
    );
    Ok((scope, model))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_build::{MavenDependency, MavenProject};

    #[test]
    fn workspace_maven_menu_preserves_manual_links_and_skips_ambiguous_or_excluded_artifacts() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let mut scope = Scope::alone(root.join("app"), root.join("cache"), Settings::default());
        let pom = |name: &str| ide_core::ipc_path::to_ipc(&root.join(name).join("pom.xml"));
        let member = |name: &str, artifact: &str| {
            // Producer ownership uses real canonical files, not synthetic paths.
            let member_root = root.join(name);
            std::fs::create_dir_all(&member_root).unwrap();
            std::fs::write(member_root.join("pom.xml"), "<project/>").unwrap();
            let mut m = MavenModel::default();
            m.projects.push(MavenProject {
                group_id: "example".into(),
                artifact_id: artifact.into(),
                version: "1".into(),
                pom: "pom.xml".into(),
                packaging: "jar".into(),
                ..Default::default()
            });
            (
                Scope::alone(root.join(name), root.join("cache"), Settings::default()),
                BuildModel { maven: Some(m), ..Default::default() },
            )
        };
        let index = producers(&[
            member("lib", "lib"),
            member("a", "duplicate"),
            member("b", "duplicate"),
            member("skipped", "skipped"),
            member("different", "different"),
            member("manual", "manual"),
        ]);
        let mut model = MavenModel::default();
        let dependencies = ["lib", "manual", "duplicate", "different", "skipped"]
            .into_iter()
            .map(|name| MavenDependency {
                group_id: "example".into(),
                artifact_id: name.into(),
                version: Some(if name == "different" { "2" } else { "1" }.into()),
                ..Default::default()
            })
            .collect();
        model.projects.push(MavenProject { dependencies, ..Default::default() });
        model.projects.push(MavenProject {
            group_id: "example".into(),
            artifact_id: "manual".into(),
            version: "2".into(),
            pom: pom("chosen"),
            ..Default::default()
        });
        scope.settings.languages.java.maven.linked_projects.push(pom("chosen"));
        scope.settings.languages.java.maven.unlinked_projects.push(pom("skipped"));
        assert_eq!(links(&scope, &model, &index, &mut HashMap::new()), [pom("lib")]);
        scope.settings.languages.java.maven.auto_discover = false;
        assert!(links(&scope, &model, &index, &mut HashMap::new()).is_empty());
    }
    #[test]
    fn workspace_maven_menu_does_not_index_relative_external_manual_poms() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let owner = base.join("owner");
        let external = base.join("external");
        for (root, artifact) in [(&owner, "owner"), (&external, "external")] {
            std::fs::create_dir_all(root).unwrap();
            std::fs::write(root.join("pom.xml"), format!(
                "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>{artifact}</artifactId><version>1</version></project>"
            )).unwrap();
        }
        let mut owner_scope = Scope::alone(owner.clone(), base.join("cache/owner"), Settings::default());
        owner_scope.settings.languages.java.maven.linked_projects.push("../external/pom.xml".into());
        let owner_model = load_declared(&owner_scope);
        let external_project =
            owner_model.maven.as_ref().unwrap().projects.iter().find(|p| p.artifact_id == "external").unwrap();
        assert_eq!(external_project.pom, "../external/pom.xml");
        assert!(
            owner.join(&external_project.pom).starts_with(&owner),
            "Path::starts_with only sees the lexical prefix"
        );
        assert!(!ide_core::canonicalize(owner.join(&external_project.pom)).unwrap().starts_with(&owner));
        let key = gav("example", "external", "1").unwrap();
        let owner_member = (owner_scope, owner_model);
        let index = producers(std::slice::from_ref(&owner_member));
        assert!(!index.contains_key(&key), "manual external alias must not become a workspace producer");
        let external_scope = Scope::alone(external.clone(), base.join("cache/external"), Settings::default());
        let external_model = load_declared(&external_scope);
        let index = producers(&[owner_member, (external_scope, external_model)]);
        let producer = index.get(&key).and_then(Option::as_ref).expect("actual open member is not ambiguous");
        assert_eq!(producer.scope.root, external);
    }

    #[cfg(unix)]
    #[test]
    fn workspace_maven_menu_does_not_index_symlinked_external_pom() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let owner = base.join("owner");
        std::fs::create_dir_all(&owner).unwrap();
        let external = base.join("external.xml");
        std::fs::write(&external, "<project/>").unwrap();
        std::os::unix::fs::symlink(&external, owner.join("pom.xml")).unwrap();
        let scope = Scope::alone(owner.clone(), base.join("cache"), Settings::default());
        let mut maven = MavenModel::default();
        maven.projects.push(MavenProject {
            group_id: "example".into(),
            artifact_id: "external".into(),
            version: "1".into(),
            pom: "pom.xml".into(),
            packaging: "jar".into(),
            ..Default::default()
        });
        let index = producers(&[(scope, BuildModel { maven: Some(maven), ..Default::default() })]);
        assert!(index.is_empty(), "a POM alias escapes the workspace even though its directory is within it");
    }

    /// The Maven cache is initially absent: no dependency:tree has resolved
    /// App -> LibA -> LibB. Auto-link the complete local build closure.
    #[test]
    fn workspace_maven_menu_discovers_cold_transitive_members() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let app = base.join("app");
        let a = base.join("lib-a");
        let b = base.join("lib-b");
        let pom = |root: &Path| ide_core::ipc_path::to_ipc(&root.join("pom.xml"));
        for (root, name, dep) in [(&app, "app", Some("lib-a")), (&a, "lib-a", Some("lib-b")), (&b, "lib-b", None)] {
            std::fs::create_dir_all(root).unwrap();
            let dependency = dep.map_or(String::new(), |dep| {
                format!("<dependencies><dependency><groupId>workspace.cold</groupId><artifactId>{dep}</artifactId><version>1</version></dependency></dependencies>")
            });
            std::fs::write(
                root.join("pom.xml"),
                format!("<project><modelVersion>4.0.0</modelVersion><groupId>workspace.cold</groupId><artifactId>{name}</artifactId><version>1</version>{dependency}</project>"),
            ).unwrap();
        }
        let make = |root: &Path| {
            let scope = Scope::alone(root.to_owned(), root.join(".test-cache"), Settings::default());
            let model = load_declared(&scope);
            (scope, model)
        };
        // Only app is selected for a launch/module build. B is not a direct
        // dependency and the three members are not in dependency order.
        let mut members = [make(&b), make(&app), make(&a)];
        connect(&mut members, |root| root == &app);
        let maven = &members[1].0.settings.languages.java.maven;
        assert_eq!(maven.linked_projects, [pom(&a), pom(&b)]);
        assert_eq!(members[1].1.maven.as_ref().unwrap().projects.len(), 3);
        assert!(members[0].0.settings.languages.java.maven.linked_projects.is_empty());
        assert!(members[2].0.settings.languages.java.maven.linked_projects.is_empty());

        let mut excluded = [make(&app), make(&a), make(&b)];
        excluded[0].0.settings.languages.java.maven.unlinked_projects.push(pom(&b));
        connect(&mut excluded, |root| root == &app);
        assert_eq!(excluded[0].0.settings.languages.java.maven.linked_projects, [pom(&a)]);

        let mut delegated = [make(&app), make(&a), make(&b)];
        delegated[1].0.settings.languages.java.maven.delegate_build = true;
        connect(&mut delegated, |root| root == &app);
        assert!(delegated[0].0.settings.languages.java.maven.linked_projects.is_empty());

        let mut manual = [make(&app), make(&a), make(&b)];
        manual[1].0.settings.languages.java.maven.linked_projects.push("../lib-b/pom.xml".into());
        manual[1].1 = load_declared(&manual[1].0);
        connect(&mut manual, |root| root == &app);
        assert!(
            manual[0].0.settings.languages.java.maven.linked_projects.is_empty(),
            "automatic linking must not discard A's explicit link"
        );
        assert_eq!(manual[1].0.settings.languages.java.maven.linked_projects, ["../lib-b/pom.xml"]);

        let mut same_reactor = [make(&app), make(&a), make(&b)];
        same_reactor[1].0.settings.languages.java.maven.linked_projects.push("pom.xml".into());
        same_reactor[1].1 = load_declared(&same_reactor[1].0);
        connect(&mut same_reactor, |root| root == &app);
        assert_eq!(same_reactor[0].0.settings.languages.java.maven.linked_projects, [pom(&a), pom(&b)]);
    }

    #[test]
    fn workspace_maven_menu_does_not_override_member_sdk_or_maven_profiles() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let app = Scope::alone(base.join("app"), base.join("cache/app"), Settings::default());
        let mut lib = Scope::alone(base.join("lib"), base.join("cache/lib"), Settings::default());
        assert!(same_build_context(&app, &lib, [Some(25)]));
        lib.settings.project_structure.modules.insert(
            ".".into(),
            ide_core::settings::ModuleStructureSettings { jdk: "explicit-module-sdk".into(), ..Default::default() },
        );
        assert!(!same_build_context(&app, &lib, [Some(25)]));
        lib.settings.project_structure.modules.clear();
        lib.settings.languages.java.maven.active_profiles = "other".into();
        assert!(!same_build_context(&app, &lib, [Some(25)]));
        lib.settings.languages.java.maven.active_profiles.clear();
        lib.settings.languages.java.maven.delegate_build = true;
        assert!(!same_build_context(&app, &lib, [Some(25)]));
    }
}
