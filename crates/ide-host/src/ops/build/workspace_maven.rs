//! Maven workspace menu builds share the single-project compiler and its fallback policy.
use super::*;
use crate::ops::java;

type Member = (workspace::Scope, BuildModel);

fn normalized_pom(root: &Path, pom: &str) -> PathBuf {
    let path = root.join(pom);
    if let Ok(real) = ide_core::canonicalize(&path) {
        return real;
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if matches!(normalized.components().next_back(), Some(std::path::Component::Normal(_))) {
                    normalized.pop();
                } else {
                    normalized.push(component);
                }
            }
            other => normalized.push(other),
        }
    }
    normalized
}

/// A linked reactor can stand in for its workspace member only when jbuild would
/// compile the same POMs with the same options. Never infer links from artifact names.
fn covers(
    owner: &workspace::Scope,
    projects: &HashMap<PathBuf, &ide_build::MavenProject>,
    (member, other): &Member,
) -> bool {
    let Some(local) = &other.maven else { return false };
    if !member.settings.languages.java.maven.unlinked_projects.is_empty()
        || local.projects.is_empty()
        || projects.len() <= local.projects.len()
        || !workspace_links::same_build_context(owner, member, local.projects.iter().map(|p| p.java_version))
    {
        return false;
    }
    local.projects.iter().all(|p| {
        projects.get(&normalized_pom(&member.root, &p.pom)).is_some_and(|q| {
            q.aggregated == p.aggregated
                && q.group_id == p.group_id
                && q.artifact_id == p.artifact_id
                && q.version == p.version
                && q.env == p.env
                && q.options == p.options
                && q.command == p.command
        })
    })
}

/// Pick one owner covering the first pending member and as many other
/// compatible pending members as possible, including non-consecutive ones.
/// Unrelated members retain their relative order. An arbitrary workspace
/// list must not force a linked member to be compiled once on its own and
/// again inside the consuming reactor.
fn linked_group(members: &[&Member]) -> (usize, Vec<usize>) {
    let mut best = (0, vec![0]);
    for (i, (owner, model)) in members.iter().copied().enumerate() {
        let maven = &owner.settings.languages.java.maven;
        if maven.linked_projects.is_empty() || maven.delegate_build {
            continue;
        }
        let Some(linked) = &model.maven else { continue };
        let projects = linked.projects.iter().map(|p| (normalized_pom(&owner.root, &p.pom), p)).collect();
        let group: Vec<_> = members
            .iter()
            .enumerate()
            .filter_map(|(j, m)| (j == i || covers(owner, &projects, m)).then_some(j))
            .collect();
        if group.first() == Some(&0) && group.len() > best.1.len() {
            best = (i, group);
        }
    }
    best
}

/// Sibling consumers have separate incremental caches. Give jbuild a single outer
/// build for overlapping reactors so its per-build source-set tracking applies
/// to their common producer as well, including during a clean rebuild.
fn shared_build(pending: &[&Member], owner: usize, group: &[usize]) -> Option<(Member, Vec<usize>)> {
    let (base, model) = pending[owner];
    let settings = &base.settings.languages.java.maven;
    if settings.linked_projects.is_empty() || !settings.unlinked_projects.is_empty() || group.len() == pending.len() {
        return None;
    }
    let mut poms: HashSet<_> =
        model.maven.as_ref()?.projects.iter().map(|p| normalized_pom(&base.root, &p.pom)).collect();
    let mut links = Vec::new();
    let mut included = group.to_vec();
    let mut candidates = Vec::new();
    for (i, (scope, model)) in pending.iter().enumerate() {
        let maven = &scope.settings.languages.java.maven;
        if group.contains(&i) || maven.linked_projects.is_empty() || !maven.unlinked_projects.is_empty() {
            continue;
        }
        let projects = &model.maven.as_ref()?.projects;
        let tops: Vec<_> =
            projects.iter().filter(|p| !p.aggregated).map(|p| normalized_pom(&scope.root, &p.pom)).collect();
        candidates.push((i, tops));
    }
    // An earlier sibling can overlap only through a later one. Revisit the
    // remaining candidates when the set grows, without rescanning their POMs.
    loop {
        let before = poms.len();
        candidates.retain(|(i, tops)| {
            if !tops.iter().any(|p| poms.contains(p)) {
                return true;
            }
            let (scope, model) = pending[*i];
            let releases = model.maven.iter().flat_map(|m| &m.projects).map(|p| p.java_version);
            if workspace_links::same_build_context(base, scope, releases) {
                for pom in tops {
                    if poms.insert(pom.clone()) {
                        links.push(ide_core::ipc_path::to_ipc(pom));
                    }
                }
                included.push(*i);
            }
            false
        });
        if before == poms.len() {
            break;
        }
    }
    if links.is_empty() {
        return None;
    }
    let mut scope = workspace::Scope {
        root: base.root.clone(),
        cache: base.cache.clone(),
        settings: base.settings.clone(),
        others: base.others.clone(),
    };
    scope.settings.languages.java.maven.linked_projects.extend(links);
    let model = with_maven_sync_options(load(&scope), &scope.cache);
    let mut coordinates = HashSet::new();
    let mut projects = HashMap::new();
    for p in &model.maven.as_ref()?.projects {
        // Never collapse competing artifacts into a new workspace resolution.
        if !coordinates.insert((&p.group_id, &p.artifact_id)) {
            return None;
        }
        projects.insert(normalized_pom(&scope.root, &p.pom), p);
    }
    let covered: Vec<_> =
        pending.iter().enumerate().filter_map(|(i, m)| covers(&scope, &projects, m).then_some(i)).collect();
    included.iter().all(|i| covered.binary_search(i).is_ok()).then_some(((scope, model), covered))
}

/// Return None to keep the original combined plan for packaging and other build systems.
#[allow(clippy::too_many_arguments)]
pub(super) fn try_build(
    name: &str,
    members: &[(workspace::Scope, BuildModel)],
    module: Option<&Path>,
    kind: BuildKind,
    service: &ide_build::jbuild::JavaBuildService,
    data_dir: &Path,
    docker_dir: &Path,
    project: &Project,
    token: &CancellationToken,
    on_event: &Channel<BuildEvent>,
) -> IdeResult<Option<BuildResult>> {
    let sink = &project.sink;
    let reported = &project.reported_files;
    let mut launch_caches = Vec::new();
    let served = |(scope, model): &(workspace::Scope, BuildModel)| match module {
        Some(file) => java::served_by_service(&scope.root, model, &scope.settings, file),
        None => java::project_served_by_service(model, &scope.settings),
    };
    if kind != BuildKind::Artifacts
        && members.iter().all(|(_, model)| model.maven.is_some() && model.gradle.is_empty())
        && members.iter().any(served)
    {
        let output = on_event.clone();
        let events = Channel::new(move |event| {
            if !matches!(event, BuildEvent::Started { .. }) {
                let _ = output.send(event);
            }
        });
        let native = |(scope, model): &Member| {
            let workspace::Scope { root, cache, settings, .. } = scope;
            let java = java::ServiceBuild { service, data_dir, root, cache, settings, model };
            let target = module.map_or(Target::Project, Target::Module);
            service_build_result(&java, target, kind, &|| {}, reported, sink, token, &events)
        };
        // A project rebuild already cleans linked reactors in dependency order.
        // Running each member separately would clean and compile those outputs again.
        let mut combine = module.is_none();
        let mut fallback = None;
        let built = workspace_maven_build(name, on_event, members, |pending| {
            if token.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let entry = pending[0];
            let (scope, model) = entry;
            if kind == BuildKind::Rebuild {
                launch_caches.push(scope.cache.clone());
            }
            let workspace::Scope { root, settings, .. } = scope;
            if served(entry) && fallback.as_ref() != Some(root) {
                let (owner, group) = if combine { linked_group(pending) } else { (0, vec![0]) };
                let shared = combine.then(|| shared_build(pending, owner, &group)).flatten();
                let (target, group) = match &shared {
                    Some((member, covered)) => (member, covered.clone()),
                    None => (pending[owner], group),
                };
                if let Some(result) = native(target)? {
                    if kind == BuildKind::Rebuild {
                        launch_caches.extend(group.iter().skip(1).map(|&i| pending[i].0.cache.clone()));
                    }
                    return Ok((result, group));
                }
                // Unsupported linked build: replay the original member order without
                // attempting the same unsupported native build a second time.
                if owner != 0 {
                    combine = false;
                    fallback = Some(pending[owner].0.root.clone());
                    if let Some(result) = native(entry)? {
                        return Ok((result, vec![0]));
                    }
                }
            }
            let plan = prepare_plan(
                compile::plan(root, model, kind, module, Some(plan_settings(root, settings)), None, token)?,
                root,
                settings,
                docker_dir,
            )?;
            let result = compile::run(root, &plan, token, &|event| {
                let _ = events.send(event);
            })?;
            for (path, items) in compile::diagnostics(&result.messages) {
                reported.insert(path.clone(), false);
                sink.emit(IdeEvent::Diagnostics {
                    path: path.into(),
                    source: compile::DIAGNOSTICS_SOURCE.into(),
                    items,
                });
            }
            Ok((result, vec![0]))
        });
        for cache in launch_caches {
            project.java_launches.for_cache(&cache).snapshots.lock().forget_reusable_snapshots();
        }
        return built.map(Some);
    }
    Ok(None)
}

/// Report one workspace build and stop at the first failure, like a combined command plan.
fn workspace_maven_build(
    name: &str,
    events: &Channel<BuildEvent>,
    members: &[Member],
    mut build: impl FnMut(&[&Member]) -> IdeResult<(BuildResult, Vec<usize>)>,
) -> IdeResult<BuildResult> {
    let started = std::time::Instant::now();
    let system = compile::BuildSystem::Javac;
    let _ = events.send(BuildEvent::Started { system, title: name.into() });
    let mut total = BuildResult {
        system,
        title: name.into(),
        success: true,
        errors: 0,
        warnings: 0,
        duration_ms: 0.0,
        messages: Vec::new(),
        output_dirs: Vec::new(),
        engine_changes: None,
    };
    let mut pending: Vec<_> = members.iter().collect();
    while !pending.is_empty() {
        let (result, group) = build(&pending)?;
        // Both single-member and coalesced builds include the first member.
        debug_assert!(group.first() == Some(&0));
        pending =
            pending.into_iter().enumerate().filter_map(|(i, member)| (!group.contains(&i)).then_some(member)).collect();
        if result.system == compile::BuildSystem::Maven {
            total.system = result.system;
        }
        total.errors += result.errors;
        total.warnings += result.warnings;
        total.messages.extend(result.messages);
        total.output_dirs.extend(result.output_dirs);
        if !result.success {
            total.success = false;
            break;
        }
    }
    total.duration_ms = started.elapsed().as_secs_f64() * 1000.0;
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_maven_menu_only_groups_compatible_members() {
        let member = |root: &str| {
            let scope = workspace::Scope::alone(root.into(), PathBuf::new(), Settings::default());
            let mut maven = ide_build::MavenModel::default();
            maven.projects.push(ide_build::MavenProject { pom: "pom.xml".into(), ..Default::default() });
            (scope, BuildModel { maven: Some(maven), ..Default::default() })
        };
        let mut pair = [member("lib"), member("app")];
        pair[1].0.settings.languages.java.maven.linked_projects.push("lib/pom.xml".into());
        assert_eq!(linked_group(&pair.iter().collect::<Vec<_>>()), (0, vec![0]));
        let path = std::env::current_dir().unwrap();
        pair[0].0.root = path.join("lib");
        // Both absolute: a mise config above the checkout then applies to both.
        pair[1].0.root = path.join("app");
        pair[1].1.maven.as_mut().unwrap().projects.push(ide_build::MavenProject {
            pom: path.join("lib/pom.xml").to_string_lossy().into_owned(),
            ..Default::default()
        });
        assert_eq!(linked_group(&pair.iter().collect::<Vec<_>>()), (1, vec![0, 1]));
        pair.reverse();
        assert_eq!(linked_group(&pair.iter().collect::<Vec<_>>()), (0, vec![0, 1]));
        pair[1].0.settings.languages.java.maven.delegate_build = true;
        assert_eq!(linked_group(&pair.iter().collect::<Vec<_>>()), (0, vec![0]));
        pair[1].0.settings.languages.java.maven.delegate_build = false;
        pair[1].1.maven.as_mut().unwrap().projects[0].options.push("-Pother".into());
        assert_eq!(linked_group(&pair.iter().collect::<Vec<_>>()), (0, vec![0]));
    }

    #[test]
    fn workspace_maven_menu_groups_nonconsecutive_members() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let member = |name: &str| {
            let scope = workspace::Scope::alone(base.join(name), base.join("cache").join(name), Settings::default());
            let mut maven = ide_build::MavenModel::default();
            maven.projects.push(ide_build::MavenProject {
                pom: "pom.xml".into(),
                artifact_id: name.into(),
                ..Default::default()
            });
            (scope, BuildModel { maven: Some(maven), ..Default::default() })
        };
        let lib = member("lib");
        let independent = member("independent");
        let mut app = member("app");
        app.0
            .settings
            .languages
            .java
            .maven
            .linked_projects
            .push(ide_core::ipc_path::to_ipc(&lib.0.root.join("pom.xml")));
        app.1.maven.as_mut().unwrap().projects.push(ide_build::MavenProject {
            pom: lib.0.root.join("pom.xml").to_string_lossy().into_owned(),
            artifact_id: "lib".into(),
            ..Default::default()
        });
        let members = [lib, independent, app];
        assert_eq!(linked_group(&members.iter().collect::<Vec<_>>()), (2, vec![0, 2]));
        let mut executed = Vec::new();
        workspace_maven_build("test", &Channel::new(|_| {}), &members, |pending| {
            let (owner, group) = linked_group(pending);
            executed.push(pending[owner].0.root.clone());
            Ok((
                BuildResult {
                    system: compile::BuildSystem::Javac,
                    title: "test".into(),
                    success: true,
                    errors: 0,
                    warnings: 0,
                    duration_ms: 0.0,
                    messages: Vec::new(),
                    output_dirs: Vec::new(),
                    engine_changes: None,
                },
                group,
            ))
        })
        .unwrap();
        assert_eq!(executed, [base.join("app"), base.join("independent")]);
    }

    #[test]
    fn workspace_maven_menu_groups_relative_manual_link() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let lib_dir = base.join("lib");
        let app_dir = base.join("app");
        for dir in [&lib_dir, &app_dir] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("pom.xml"), "<project/>").unwrap();
        }
        let lib = {
            let scope = workspace::Scope::alone(lib_dir.clone(), base.join("cache/lib"), Settings::default());
            let mut maven = ide_build::MavenModel::default();
            maven.projects.push(ide_build::MavenProject {
                pom: "pom.xml".into(),
                artifact_id: "lib".into(),
                ..Default::default()
            });
            (scope, BuildModel { maven: Some(maven), ..Default::default() })
        };
        let mut app = {
            let scope = workspace::Scope::alone(app_dir.clone(), base.join("cache/app"), Settings::default());
            let mut maven = ide_build::MavenModel::default();
            maven.projects.push(ide_build::MavenProject {
                pom: "pom.xml".into(),
                artifact_id: "app".into(),
                ..Default::default()
            });
            maven.projects.push(ide_build::MavenProject {
                pom: "../lib/pom.xml".into(),
                artifact_id: "lib".into(),
                ..Default::default()
            });
            (scope, BuildModel { maven: Some(maven), ..Default::default() })
        };
        app.0.settings.languages.java.maven.linked_projects.push("../lib/pom.xml".into());
        let members = [lib, app];
        assert_eq!(linked_group(&members.iter().collect::<Vec<_>>()), (1, vec![0, 1]));
    }

    /// The consumer has no installed copy of this dependency, and must see edits in the same build.
    #[tokio::test]
    async fn workspace_maven_menu_builds_linked_sources_once() {
        if std::env::var_os("JAVA_HOME").is_none()
            || ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path()).is_none()
        {
            eprintln!("skipped: needs JAVA_HOME and mvn");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let lib = base.join("lib");
        let app = base.join("app");
        for dir in [&lib, &app] {
            std::fs::create_dir_all(dir.join("src/main/java")).unwrap();
            std::fs::create_dir_all(dir.join(".openidea")).unwrap();
            let name = dir.file_name().unwrap().to_str().unwrap();
            let deps = if dir == &app {
                "<dependencies><dependency><groupId>test.workspace</groupId><artifactId>lib</artifactId>
                 <version>1</version></dependency></dependencies>"
            } else {
                ""
            };
            std::fs::write(
                dir.join("pom.xml"),
                format!(
                    "<project><modelVersion>4.0.0</modelVersion><groupId>test.workspace</groupId>
                 <artifactId>{name}</artifactId><version>1</version>{deps}
                 <properties><maven.compiler.release>11</maven.compiler.release></properties></project>"
                ),
            )
            .unwrap();
        }
        let workspace = serde_json::json!({"version":1,"name":"linked","projects":[lib,app]});
        std::fs::write(lib.join(".openidea/workspace.json"), workspace.to_string()).unwrap();
        let source = lib.join("src/main/java/Lib.java");
        std::fs::write(&source, "public class Lib { public static int value() { return 1; } }").unwrap();
        std::fs::write(app.join("src/main/java/App.java"), "class App { int value = Lib.value(); }").unwrap();
        let host = Host::new(crate::HostConfig::for_test(&base));
        host.trust.decide(&lib, true, false).unwrap();
        host.trust.decide(&app, true, false).unwrap();
        host.open_project("main", &lib).unwrap();
        let project = host.project("main").unwrap();
        let (scope, prepared) = workspace_links::scope_and_model(&project, &app, false).unwrap();
        let lib_pom = ide_core::ipc_path::to_ipc(&lib.join("pom.xml"));
        assert_eq!(scope.settings.languages.java.maven.linked_projects, [lib_pom]);
        assert_eq!(prepared, with_maven_sync_options(load(&scope), &scope.cache));
        let (gradle_scope, _) = workspace_links::scope_and_model(&project, &app, true).unwrap();
        assert!(gradle_scope.settings.languages.java.maven.linked_projects.is_empty());
        let preparations = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let run = || {
            let observed = preparations.clone();
            build_run(
                &host,
                "main",
                BuildKind::Build,
                None,
                None,
                false,
                RequestId::next(),
                vec![],
                Channel::new(move |event| match event {
                    BuildEvent::Progress { message, .. } if message.starts_with("Generating sources and reading") => {
                        observed.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                    BuildEvent::Output { text, .. } if text.contains("build tool") || text.contains("[ERROR]") => {
                        eprint!("{text}")
                    }
                    _ => {}
                }),
            )
        };
        let first = run().await.unwrap();
        assert!(first.success, "{:?}", first.messages);
        assert_eq!(first.system, compile::BuildSystem::Javac);
        let cold = preparations.swap(0, std::sync::atomic::Ordering::Relaxed);
        assert_eq!(cold, 2);
        let output = app.join("target/classes/App.class");
        let library = lib.join("target/classes/Lib.class");
        let original = std::fs::read(&library).unwrap();
        let bytes = std::fs::read(&output).unwrap();
        let modified = || std::fs::metadata(&output).unwrap().modified().unwrap();
        let before = modified();
        assert!(run().await.unwrap().success);
        assert_eq!(before, modified());
        assert_eq!(preparations.load(std::sync::atomic::Ordering::Relaxed), 0);
        std::fs::write(&source, "public class Lib { public static int value() { return 2; } }").unwrap();
        let changed = run().await.unwrap();
        assert!(changed.success, "{:?}", changed.messages);
        assert_ne!(original, std::fs::read(&library).unwrap());
        assert_eq!(bytes, std::fs::read(&output).unwrap());
        assert_eq!(before, modified());
        let outputs = first.output_dirs.iter().filter(|dir| Path::new(dir) == lib.join("target/classes")).count();
        assert_eq!(outputs, 1, "{:?}", first.output_dirs);
        let launch = java::java_resolve_launch(
            &host,
            "main",
            app.clone(),
            false,
            ide_run::BuildPolicy::Automatic,
            RequestId::next(),
            false,
            false,
            Channel::new(|_| {}),
        )
        .await
        .unwrap();
        assert!(launch.class_paths.iter().any(|p| Path::new(p) == lib.join("target/classes")));
        assert!(!launch.class_paths.iter().any(|p| Path::new(p).ends_with("lib-1.jar")));
        assert!(!app.join(".openidea/settings.toml").exists());
        host.shutdown().await;
    }
    /// Two consumers must share the producer even when neither covers the whole workspace.
    #[tokio::test]
    async fn workspace_maven_menu_shared_producer() {
        if std::env::var_os("JAVA_HOME").is_none()
            || ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path()).is_none()
        {
            eprintln!("skipped: needs JAVA_HOME and mvn");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let lib = base.join("lib");
        let a = base.join("app-a");
        let b = base.join("app-b");
        let host = Host::new(crate::HostConfig::for_test(&base));
        for root in [&a, &lib, &b] {
            std::fs::create_dir_all(root.join("src/main/java")).unwrap();
            let id = root.file_name().unwrap().to_str().unwrap();
            let dep = if root == &lib {
                ""
            } else {
                "<dependencies><dependency><groupId>test.shared</groupId><artifactId>lib</artifactId>
                 <version>1</version></dependency></dependencies>"
            };
            std::fs::write(
                root.join("pom.xml"),
                format!(
                    "<project><modelVersion>4.0.0</modelVersion><groupId>test.shared</groupId>
                 <artifactId>{id}</artifactId><version>1</version>{dep}
                 <properties><maven.compiler.release>11</maven.compiler.release></properties></project>"
                ),
            )
            .unwrap();
            host.trust.decide(root, true, false).unwrap();
        }
        let source = lib.join("src/main/java/Lib.java");
        std::fs::write(&source, "public class Lib { public static int value() { return 1; } }").unwrap();
        std::fs::write(a.join("src/main/java/A.java"), "class A { int n = Lib.value(); }").unwrap();
        std::fs::write(b.join("src/main/java/B.java"), "class B { int n = Lib.value(); }").unwrap();
        std::fs::create_dir_all(a.join(".openidea")).unwrap();
        let workspace = serde_json::json!({"version":1,"name":"shared","projects":[a,lib,b]});
        std::fs::write(a.join(".openidea/workspace.json"), workspace.to_string()).unwrap();
        host.open_project("main", &a).unwrap();
        let project = host.project("main").unwrap();
        let mut members =
            workspace_links::menu_members(&project, &[lib.clone(), b.clone(), a.clone()], BuildKind::Build, |_| true);
        let grouped = |members: &[Member]| {
            let pending: Vec<_> = members.iter().collect();
            let (owner, group) = linked_group(&pending);
            shared_build(&pending, owner, &group).map(|(_, covered)| covered)
        };
        assert_eq!(grouped(&members), Some(vec![0, 1, 2]));
        members[2].0.settings.languages.java.maven.active_profiles = "different".into();
        assert_eq!(grouped(&members), None);
        members[2].0.settings.languages.java.maven.active_profiles.clear();
        members[2].0.settings.languages.java.maven.delegate_build = true;
        assert_eq!(grouped(&members), None);
        let commands = Arc::new(std::sync::Mutex::new(Vec::new()));
        let run = |kind| {
            let seen = commands.clone();
            build_run(
                &host,
                "main",
                kind,
                None,
                None,
                false,
                RequestId::next(),
                vec![],
                Channel::new(move |event| {
                    if let BuildEvent::Step { command, .. } = event
                        && let Some(module) =
                            command.strip_prefix("javac ").and_then(|s| s.split_once(" (")).map(|p| p.0)
                    {
                        seen.lock().unwrap().push(module.to_owned());
                    }
                }),
            )
        };
        let check = |result: BuildResult, expected: &[&str]| {
            assert!(result.success, "{:?}", result.messages);
            assert_eq!(result.system, compile::BuildSystem::Javac);
            let mut actual = std::mem::take(&mut *commands.lock().unwrap());
            actual.sort();
            assert_eq!(actual, expected);
        };
        let all = ["app-a", "app-b", "lib"];
        check(run(BuildKind::Build).await.unwrap(), &all);
        check(run(BuildKind::Build).await.unwrap(), &[]);
        std::fs::write(&source, "public class Lib { public static int value() { return 2; } }").unwrap();
        check(run(BuildKind::Build).await.unwrap(), &["lib"]);
        check(run(BuildKind::Rebuild).await.unwrap(), &all);
        host.shutdown().await;
    }

    /// Exercise the menu command with real class files, including a delegated sibling.
    #[tokio::test]
    async fn workspace_maven_menu_reuses_unchanged_classes() {
        if std::env::var_os("JAVA_HOME").is_none()
            || ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path()).is_none()
        {
            eprintln!("skipped: needs JAVA_HOME and mvn");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("first");
        let other = base.join("second");
        for dir in [&root, &other] {
            std::fs::create_dir_all(dir.join("src/main/java")).unwrap();
            std::fs::create_dir_all(dir.join(".openidea")).unwrap();
            let name = dir.file_name().unwrap().to_str().unwrap();
            std::fs::write(
                dir.join("pom.xml"),
                format!(
                    "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>{name}</artifactId>
                <version>1</version><properties><maven.compiler.source>11</maven.compiler.source>
                <maven.compiler.target>11</maven.compiler.target></properties></project>"
                ),
            )
            .unwrap();
            std::fs::write(dir.join("src/main/java/Main.java"), "class Main {}").unwrap();
        }
        let workspace = serde_json::json!({"version":1,"name":"both","projects":[root,other]});
        std::fs::write(root.join(".openidea/workspace.json"), workspace.to_string()).unwrap();
        std::fs::write(other.join(".openidea/settings.toml"), "[languages.java.maven]\ndelegateBuild = true\n")
            .unwrap();
        let host = Host::new(crate::HostConfig::for_test(&base));
        host.trust.decide(&root, true, false).unwrap();
        host.trust.decide(&other, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let run = |file| {
            build_run(
                &host,
                "main",
                BuildKind::Build,
                file,
                None,
                false,
                RequestId::next(),
                vec![],
                Channel::new(|event| {
                    if let BuildEvent::Output { text, .. } = event {
                        eprint!("{text}");
                    }
                }),
            )
        };
        let first = run(None).await.unwrap();
        assert!(first.success, "{:?}", first.messages);
        assert_eq!(first.system, compile::BuildSystem::Maven);
        assert!(first.output_dirs.iter().any(|dir| Path::new(dir) == root.join("target/classes")));
        assert!(other.join("target/classes/Main.class").is_file());
        let class = root.join("target/classes/Main.class");
        let modified = || std::fs::metadata(&class).unwrap().modified().unwrap();
        let before = modified();
        let next = run(Some(root.clone())).await.unwrap();
        assert!(next.success);
        assert_eq!(next.system, compile::BuildSystem::Javac);
        assert_eq!(before, modified());
        std::fs::write(root.join("src/main/java/Main.java"), "class Main { int value; }").unwrap();
        assert!(run(Some(root.clone())).await.unwrap().success);
        assert_ne!(before, modified());
        host.shutdown().await;
    }
}
