//! Resolve linked artifacts in delegated Maven launches, from compilation through the classpath probe.
use super::*;

const ARTIFACTS: &str = "-Dopenidea.launch.artifacts=";
type Reactor<'a> = (usize, &'a str);
type Coordinates<'a> = (&'a str, &'a str, &'a str);

#[derive(Default)]
struct Upstream<'a> {
    selected: BTreeMap<Reactor<'a>, BTreeMap<PathBuf, bool>>,
    edges: BTreeMap<Reactor<'a>, BTreeSet<Reactor<'a>>>,
    ambiguous: HashSet<String>,
}

impl<'a> Upstream<'a> {
    fn select(scopes: &[(&Path, &'a BuildModel)], modules: &[PathBuf], test: bool) -> Self {
        let mut projects: HashMap<Coordinates, _> = HashMap::new();
        for (index, (_, model)) in scopes.iter().enumerate() {
            for p in model.maven.iter().flat_map(|m| &m.projects) {
                // An ambiguous coordinate remains Maven's to resolve.
                let key = (p.group_id.as_str(), p.artifact_id.as_str(), p.version.as_str());
                projects.entry(key).and_modify(|v| *v = None).or_insert(Some((index, p)));
            }
        }
        let mut graph = Self::default();
        let mut pending: Vec<_> = modules.iter().map(|m| (0, m.clone(), test)).collect();
        while let Some((i, module, tests)) = pending.pop() {
            let (root, model) = scopes[i];
            let Some(m) = &model.maven else { continue };
            let Some(top) = maven_reactor(m, &rel_str(root, &module)) else { continue };
            let key = (i, top.pom.as_str());
            let selected = graph.selected.entry(key).or_default();
            if let Some(previous) = selected.get(&module)
                && (*previous || !tests)
            {
                continue;
            }
            selected.insert(module.clone(), tests);
            for p in maven_launch_projects(root, m, &module, tests) {
                for dep in p.dependencies.iter().chain(&p.unpack_inputs) {
                    if !dep.resolved() || dep.scope == "system" || (dep.scope == "test" && !tests) {
                        continue;
                    }
                    let Some(version) = dep.version.as_deref() else { continue };
                    let coords = (dep.group_id.as_str(), dep.artifact_id.as_str(), version);
                    let Some(&Some((j, other))) = projects.get(&coords) else { continue };
                    let (dir, linked) = scopes[j];
                    let Some(parent) = maven::reactor_for_pom(linked.maven.as_ref().unwrap(), &other.pom) else {
                        continue;
                    };
                    let target = (j, parent.pom.as_str());
                    if target != key {
                        graph.edges.entry(key).or_default().insert(target);
                        pending.push((j, subdir(dir, &other.dir), is_test_jar_dependency(dep)));
                    }
                }
            }
        }
        for ((g, a, v), p) in projects {
            if p.is_none() {
                graph.ambiguous.insert(format!("{g}:{a}:{v}"));
            }
        }
        graph
    }

    fn order(&mut self) -> IdeResult<Vec<Reactor<'a>>> {
        let mut order = Vec::new();
        while !self.edges.is_empty() {
            let ready: BTreeSet<_> =
                self.edges.values().flatten().copied().filter(|r| !self.edges.contains_key(r)).collect();
            if ready.is_empty() {
                return Err(IdeError::invalid("Cyclic dependency between linked Maven reactors"));
            }
            order.extend(ready.iter().copied());
            self.edges.retain(|_, deps| {
                deps.retain(|r| !ready.contains(r));
                !deps.is_empty()
            });
        }
        Ok(order)
    }
}

/// Build each dependency in its own reactor. Only the launch's private model receives the
/// workspace reader option, so the same artifacts reach the compile and runtime classpaths.
#[allow(clippy::too_many_arguments)]
pub fn prepare_linked_launch(
    root: &Path,
    model: &mut BuildModel,
    modules: &[PathBuf],
    test: bool,
    kind: BuildKind,
    others: &[(PathBuf, BuildModel)],
    cancel: &CancellationToken,
    on_event: &(dyn Fn(BuildEvent) + Sync),
) -> IdeResult<()> {
    let scopes: Vec<_> =
        std::iter::once((root, &*model)).chain(others.iter().map(|(dir, model)| (dir.as_path(), model))).collect();
    let mut graph = Upstream::select(&scopes, modules, test);
    let order = graph.order()?;
    if order.is_empty() {
        return Ok(());
    }
    let mut manifest = String::new();
    for key in order {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let (dir, build) = scopes[key.0];
        let selected: Vec<_> = graph.selected[&key].keys().cloned().collect();
        let mut plan = merged_launch_plan(dir, build, &selected, true, BuildKind::Artifacts, cancel)?;
        if plan.system != BuildSystem::Maven || plan.steps.len() != 1 {
            return Err(IdeError::invalid("Expected a linked Maven reactor"));
        }
        let step = &mut plan.steps[0];
        let tests = graph.selected[&key].values().any(|&include| include)
            || selected.iter().any(|p| has_reactor_test_jar(dir, build, p));
        if !tests {
            step.args.push("-Dmaven.test.skip=true".into());
        }
        let outputs = maven_outputs(dir);
        let _outputs = acquire_turn(
            || outputs.try_write(),
            cancel,
            || {
                on_event(BuildEvent::Progress { message: WAITING.into(), fraction: None });
            },
        )?;
        if !manifest.is_empty() {
            step.args.push(format!("{ARTIFACTS}{}", launch_file(manifest.as_bytes(), "tsv")?.display()));
        }
        enable_reader(step)?;
        let (produced, stamp) = linked_launch::delegated_package(
            dir,
            build.maven.as_ref().unwrap(),
            &selected,
            &plan,
            kind,
            cancel,
            |force_clean| {
                let mut plan = plan.clone();
                let step = &mut plan.steps[0];
                let mut clean = force_clean;
                let mut records = Vec::new();
                for module in &selected {
                    let Some(inputs) = launch_fingerprint(dir, build, module, tests, None, cancel)? else {
                        clean = true;
                        continue;
                    };
                    let name = blake3::hash(module.to_string_lossy().as_bytes());
                    let path = ide_core::private_temp::dir("maven-launch")?.join(format!("{name}-{tests}.json"));
                    let files: BTreeSet<_> = inputs.input_files().map(Path::to_owned).collect();
                    if let Ok(bytes) = std::fs::read(&path)
                        && let Ok(old) = serde_json::from_slice::<BTreeSet<PathBuf>>(&bytes)
                    {
                        clean |= !old.is_subset(&files);
                    } else if let Some(maven) = &build.maven {
                        // Without a usable input record the existing outputs may belong to another branch.
                        clean |= maven_launch_output_dirs(dir, maven, module, tests).iter().any(|p| p.is_dir());
                    }
                    records.push((path, files));
                }
                if clean {
                    step.args.insert(0, "clean".into());
                }
                let record = tempfile::NamedTempFile::new()?;
                step.args.push(format!("-Dopenidea.launch.record={}", record.path().display()));
                if let Some(failure) = launch_failure(&run_sharing_outputs(dir, &plan, cancel, on_event)?) {
                    return Err(IdeError::internal(failure));
                }
                let produced = std::fs::read_to_string(record.path())?;
                if produced.is_empty() {
                    return Err(IdeError::internal("Maven did not report its linked artifacts"));
                }
                for (path, inputs) in records {
                    if let Ok(bytes) = serde_json::to_vec(&inputs) {
                        let _ = std::fs::write(path, bytes);
                    }
                }
                Ok(produced)
            },
        )?;
        // A rebuilt producer can publish different bytes under the same filename.
        manifest.push_str(&format!("#{stamp}\n"));
        for line in produced.lines() {
            if let Some((gav, _)) = line.split_once('\t')
                && !graph.ambiguous.contains(gav)
            {
                manifest.push_str(line);
                manifest.push('\n');
            }
        }
    }
    let file = launch_file(manifest.as_bytes(), "tsv")?;
    let top = launch_reactor(root, model, &modules[0]).ok_or_else(|| IdeError::invalid("No launch reactor"))?;
    let p = model
        .maven
        .iter_mut()
        .flat_map(|m| &mut m.projects)
        .find(|p| p.dir == top)
        .ok_or_else(|| IdeError::invalid("No launch reactor"))?;
    p.options.push(format!("{ARTIFACTS}{}", file.display()));
    Ok(())
}

/// A language server fallback can still name the installed SNAPSHOT.
pub fn uses_linked_artifacts(model: &BuildModel) -> bool {
    model.maven.iter().flat_map(|m| &m.projects).any(|p| p.options.iter().any(|o| o.starts_with(ARTIFACTS)))
}

fn enable_reader(step: &mut BuildStep) -> IdeResult<()> {
    if !step.args.iter().any(|arg| arg.starts_with(EXTENSIONS)) {
        step.args.extend(own_extensions(step).map(|paths| format!("{EXTENSIONS}{paths}")));
    }
    add_extension(step)
}

pub(super) fn enable_if_linked(step: &mut BuildStep) -> IdeResult<()> {
    if step.args.iter().any(|a| a.starts_with(ARTIFACTS)) {
        enable_reader(step)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn member(root: &Path, name: &str, deps: &str) -> (PathBuf, BuildModel) {
        let dir = root.join(name);
        fs::create_dir_all(&dir).unwrap();
        let deps = deps.split_whitespace().map(|d| format!(
            "<dependency><groupId>ide.test</groupId><artifactId>{d}</artifactId><version>1-SNAPSHOT</version></dependency>"
        )).collect::<String>();
        let pom = format!(
            "<project><modelVersion>4.0.0</modelVersion><groupId>ide.test</groupId>
            <artifactId>{name}</artifactId><version>1-SNAPSHOT</version>
            <properties><maven.compiler.release>8</maven.compiler.release></properties>
            <dependencies>{deps}</dependencies></project>"
        );
        fs::write(dir.join("pom.xml"), pom).unwrap();
        let build = crate::load(&dir, &dir.join("cache"), None);
        (dir, build)
    }

    #[test]
    fn orders_only_unambiguous_linked_dependencies_and_rejects_cycles() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let app = member(root, "app", "lib extra");
        let lib = member(root, "lib", "base");
        let base = member(root, "base", "");
        let extra = member(root, "extra", "");
        let scopes =
            [(&*app.0, &app.1), (&*lib.0, &lib.1), (&*base.0, &base.1), (&*extra.0, &extra.1), (&*extra.0, &extra.1)];
        let mut graph = Upstream::select(&scopes, std::slice::from_ref(&app.0), false);
        assert_eq!(graph.order().unwrap(), [(2, "pom.xml"), (1, "pom.xml")]);
        assert!(graph.ambiguous.contains("ide.test:extra:1-SNAPSHOT"));
        let mut cycle = member(root, "base", "app");
        let scopes = [(&*app.0, &app.1), (&*lib.0, &lib.1), (&*cycle.0, &cycle.1)];
        assert!(Upstream::select(&scopes, std::slice::from_ref(&app.0), false).order().is_err());
        cycle.1.maven.as_mut().unwrap().projects[0].dependencies[0].scope = "test".into();
        let scopes = [(&*app.0, &app.1), (&*lib.0, &lib.1), (&*cycle.0, &cycle.1)];
        assert_eq!(Upstream::select(&scopes, std::slice::from_ref(&app.0), false).order().unwrap().len(), 2);
    }

    #[test]
    #[ignore = "requires Maven and a JDK"]
    fn delegated_launch_compiles_and_runs_with_a_linked_snapshot() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let (app, mut model) = member(&root, "app", "lib");
        let lib = member(&root, "lib", "");
        let source = |dir: &Path, name: &str, body: &str| {
            let src = dir.join("src/main/java/demo");
            fs::create_dir_all(&src).unwrap();
            fs::write(src.join(format!("{name}.java")), format!("package demo; public class {name} {{ {body} }}"))
                .unwrap();
        };
        source(&lib.0, "Lib", "public static String added(){ return \"fresh\"; }");
        source(&app, "App", "public static void main(String[] args){ System.out.println(Lib.added()); }");
        let cancel = CancellationToken::new();
        let event = |e| eprintln!("{e:?}");
        let jar = lib.0.join("target/lib-1-SNAPSHOT.jar");
        let resources = lib.0.join("src/main/resources");
        fs::create_dir_all(&resources).unwrap();
        // Output left by a different branch before the first delegated launch.
        let stale = lib.0.join("target/classes/old-branch.xml");
        fs::create_dir_all(stale.parent().unwrap()).unwrap();
        fs::write(&stale, "<stale/>").unwrap();
        fs::write(resources.join("deleted.xml"), "<old/>").unwrap();
        prepare_linked_launch(
            &app,
            &mut model.clone(),
            std::slice::from_ref(&app),
            false,
            BuildKind::Build,
            std::slice::from_ref(&lib),
            &cancel,
            &event,
        )
        .unwrap();
        assert!(lib.0.join("target/classes/deleted.xml").exists());
        assert!(!stale.exists());
        // Reopening an unchanged workspace must not start another Maven package.
        prepare_linked_launch(
            &app,
            &mut model.clone(),
            std::slice::from_ref(&app),
            false,
            BuildKind::Build,
            std::slice::from_ref(&lib),
            &cancel,
            &|event| assert!(!matches!(event, BuildEvent::Step { .. }), "{event:?}"),
        )
        .unwrap();
        fs::remove_file(resources.join("deleted.xml")).unwrap();
        prepare_linked_launch(
            &app,
            &mut model,
            std::slice::from_ref(&app),
            false,
            BuildKind::Build,
            &[lib],
            &cancel,
            &event,
        )
        .unwrap();
        assert!(!jar.parent().unwrap().join("classes/deleted.xml").exists());
        assert!(uses_linked_artifacts(&model));
        let result = build_for_launch(&app, &model, &app, false, BuildKind::Build, &cancel, &event).unwrap();
        assert_eq!(result.failure, None);
        let cp = module_classpath(&app, &model, &app, false, false, None, &root.join("cache"), &cancel).unwrap();
        assert!(std::env::split_paths(&cp).any(|p| p == jar), "{cp}");
        let out = std::process::Command::new("java").args(["-cp", &cp, "demo.App"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "fresh", "{out:?}");
    }
}
