//! Module-scoped Maven menu builds (`Build Project` on a multi-module reactor, #4078).
//!
//! A project build used to run every linked reactor from end to end; only the
//! all-or-nothing up-to-date check could skip it, so one edited file anywhere
//! paid a full reactor build. This module narrows the scope: per-module input
//! fingerprints recorded after the last successful build tell which modules'
//! sources, resources, POM chain or outputs changed, the module dependency graph
//! spreads that to the modules depending on them, and the reactor runs
//! `mvn -pl <modules> -am` over just that set. Maven still decides what
//! recompiles inside the selected modules; `-am` keeps the upstream modules a
//! changed module was built against. Reactors without a usable record, and any
//! analysis that cannot resolve its inputs, build everything as before.

use super::up_to_date::restamp;
use super::*;
use std::fs;
use std::time::SystemTime;

/// The per-module input fingerprints of one reactor's last successful build.
#[derive(serde::Serialize, serde::Deserialize)]
struct ReactorRecord {
    /// Module directory (project-relative, `/`-separated) → its record.
    modules: BTreeMap<String, ModuleRecord>,
    /// Maven built it because the IDE's Java build couldn't, see [`Narrowing::left_only`].
    #[serde(default)]
    left: bool,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct ModuleRecord {
    fingerprint: LaunchFingerprint,
    /// Output folders of the module that existed after the build, relative to the
    /// project. Deleting one outside the IDE (`mvn clean` in a terminal) leaves every
    /// input unchanged, so the module is rebuilt only while they are gone.
    outputs: Vec<PathBuf>,
}

fn record_path(cache: &Path, top_dir: &str) -> PathBuf {
    let base = cache.join("menu-build").join("modules");
    if top_dir.is_empty() {
        base.join("root.json")
    } else {
        crate::gradle::state_path(&base, &format!("{top_dir}.json"))
    }
}

fn load_record(cache: &Path, top_dir: &str) -> Option<ReactorRecord> {
    let bytes = fs::read(record_path(cache, top_dir)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Projects of `reactor` that (transitively) depend on one of `changed`, through
/// dependencies whose version matches the provider. The reverse of the launch
/// upstream walk: a changed module's new classes force its consumers to recompile,
/// `test`-scoped ones included, since the project build compiles every module's tests.
fn affected_projects(reactor: &[&maven::MavenProject], changed: &HashSet<String>) -> HashSet<String> {
    let mut affected = changed.clone();
    let mut pending: Vec<&str> = changed.iter().map(String::as_str).collect();
    while let Some(dir) = pending.pop() {
        let Some(upstream) = reactor.iter().find(|p| p.dir == dir) else { continue };
        for consumer in reactor {
            if affected.contains(&consumer.dir) {
                continue;
            }
            let depends = consumer.dependencies.iter().any(|d| {
                d.resolved()
                    && upstream.group_id == d.group_id
                    && upstream.artifact_id == d.artifact_id
                    && d.version.as_ref().is_none_or(|v| *v == upstream.version)
            });
            if depends {
                affected.insert(consumer.dir.clone());
                pending.push(consumer.dir.as_str());
            }
        }
    }
    affected
}

/// `-pl` entries of the affected modules, relative to the reactor root the step
/// runs in, sorted so the command line does not depend on the model's project
/// order (Maven reorders the selection into its own reactor order anyway).
fn selection(
    root: &Path,
    top: &maven::MavenProject,
    reactor: &[&maven::MavenProject],
    affected: &HashSet<String>,
) -> String {
    let mut entries: Vec<String> = reactor
        .iter()
        .filter(|p| affected.contains(&p.dir))
        .filter_map(|p| maven::module_selector(root, top, p))
        .collect();
    entries.sort();
    entries.dedup();
    entries.join(",")
}

/// Narrowed `Build Project` steps: per reactor, one full step when the reactor
/// or most of it is affected, one `-pl <modules> -am` step for the affected
/// subset, or no step at all when nothing changed since the last successful
/// build. `None` = some module's inputs cannot be fingerprinted, so the caller
/// falls back to the unscoped build. The `step` closure builds a reactor step
/// with the caller's goals and options.
pub(super) fn narrowed_maven_steps(
    narrowing: &mut Narrowing,
    root: &Path,
    m: &maven::MavenModel,
    step: &impl Fn(&maven::MavenProject, &[String]) -> IdeResult<BuildStep>,
    cancel: &CancellationToken,
) -> IdeResult<Option<Vec<BuildStep>>> {
    let mut steps = Vec::new();
    let (mut unchanged, mut rebuilt) = (HashSet::new(), HashSet::new());
    let paths = |inputs: &LaunchFingerprint| -> Vec<PathBuf> {
        inputs.input_files().map(|file| normalize(&root.join(file))).collect()
    };
    for top in m.projects.iter().filter(|p| !p.aggregated) {
        let record = load_record(narrowing.cache, &top.reactor_cache_key());
        let usable = |r: &ReactorRecord| (r.left || !narrowing.left_only) && !super::reactor_used_open_parent(m, top);
        let Some(record) = record.filter(usable) else {
            steps.push(step(top, &[])?);
            continue;
        };
        let reactor = reactor_projects(m, top);
        // `built` adds the modules Maven gets although nothing changed in them.
        let (mut changed, mut built) = (HashSet::new(), HashSet::new());
        let mut lying: Vec<PathBuf> = Vec::new();
        let mut inputs = Vec::new();
        for project in &reactor {
            let Some(current) = fingerprint::module_fingerprint(root, project, cancel)? else {
                return Ok(None);
            };
            let Some(recorded) = record.modules.get(&project.dir) else {
                changed.insert(project.dir.clone());
                inputs.push((&project.dir, current));
                continue;
            };
            if recorded.fingerprint != current {
                changed.insert(project.dir.clone());
                lying.extend(recorded.fingerprint.mtime_preserved_edits(&current));
            }
            // Maven decides about these, see `builds_outside`.
            if Path::new(&project.dir).is_absolute() {
                built.insert(project.dir.clone());
            }
            if !recorded.outputs.iter().all(|out| root.join(out).is_dir()) {
                changed.insert(project.dir.clone());
            }
            inputs.push((&project.dir, current));
        }
        let affected = affected_projects(&reactor, &changed);
        for (dir, fingerprint) in inputs {
            let files = if affected.contains(dir) { &mut rebuilt } else { &mut unchanged };
            files.extend(paths(&fingerprint));
        }
        // What a module no longer builds may still be an input of another.
        for (_, recorded) in record.modules.iter().filter(|(dir, _)| affected.contains(*dir)) {
            rebuilt.extend(paths(&recorded.fingerprint));
        }
        built.extend(changed);
        if built.is_empty() {
            continue;
        }
        let affected = affected_projects(&reactor, &built);
        restamp(root, &lying);
        if affected.len() >= reactor.len() || affected.contains(&top.dir) {
            steps.push(step(top, &[])?);
        } else {
            let pl = selection(root, top, &reactor, &affected);
            if pl.is_empty() {
                steps.push(step(top, &[])?);
            } else {
                let narrowed = ["-pl".into(), pl, "-am".into()];
                steps.push(BuildStep { narrowed: narrowed.to_vec(), ..step(top, &narrowed)? });
            }
        }
    }
    // Modules may share a source folder.
    narrowing.unchanged = &unchanged - &rebuilt;
    Ok(Some(steps))
}

/// Records the per-module inputs of every linked reactor as the baseline of the
/// next narrowed build. Failures are swallowed: a missing record only costs one
/// unscoped Maven run. Called after a successful project build.
pub fn record_module_build(
    cache: &Path,
    root: &Path,
    model: &BuildModel,
    started: SystemTime,
    cancel: &CancellationToken,
) {
    record_reactors(cache, root, model, started, false, cancel);
}

/// [`record_module_build`] of the reactors Maven built because the IDE's Java build couldn't.
pub fn record_left_builds(
    cache: &Path,
    root: &Path,
    model: &BuildModel,
    started: SystemTime,
    cancel: &CancellationToken,
) {
    record_reactors(cache, root, model, started, true, cancel);
}

fn record_reactors(
    cache: &Path,
    root: &Path,
    model: &BuildModel,
    started: SystemTime,
    left: bool,
    cancel: &CancellationToken,
) {
    let Some(m) = &model.maven else { return };
    for top in m.projects.iter().filter(|p| !p.aggregated && !super::reactor_used_open_parent(m, p)) {
        let mut modules = BTreeMap::new();
        for project in reactor_projects(m, top) {
            let Ok(Some(fingerprint)) = fingerprint::module_fingerprint(root, project, cancel) else { continue };
            // Edited while the build ran: it may not be in the outputs.
            if fingerprint.edited_since(started) {
                continue;
            }
            let outputs = ["target/classes", "target/test-classes"]
                .iter()
                .map(|out| Path::new(&project.dir).join(out))
                .filter(|rel| root.join(rel).is_dir())
                .collect();
            modules.insert(project.dir.clone(), ModuleRecord { fingerprint, outputs });
        }
        let path = record_path(cache, &top.reactor_cache_key());
        if path.parent().is_some_and(|p| fs::create_dir_all(p).is_err()) {
            continue;
        }
        let Ok(bytes) = serde_json::to_vec(&ReactorRecord { modules, left }) else { continue };
        let _ = fs::write(&path, bytes);
    }
}

/// Drops what is recorded of Maven's last build of a reactor, before the IDE's Java build touches its
/// output folders: from then on the records say nothing about what is in them.
pub(crate) fn forget_maven_build(cache: &Path, key: &str) -> IdeResult<()> {
    forget_reactor(cache, key)?;
    gone(fs::remove_dir_all(cache.join("menu-build").join("records")))
}

/// [`forget_maven_build`] without the record that nothing in the folder changed.
pub(crate) fn forget_reactor(cache: &Path, key: &str) -> IdeResult<()> {
    gone(fs::remove_file(record_path(cache, key)))
}

/// [`forget_reactor`] of the modules in `dirs` only: the next build runs Maven for these.
pub(crate) fn forget_maven_modules(cache: &Path, root: &Path, key: &str, dirs: &HashSet<&Path>) -> IdeResult<()> {
    let bytes = match fs::read(record_path(cache, key)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        read => read?,
    };
    // One that can't be parsed says nothing to the next build either.
    let Ok(mut record) = serde_json::from_slice::<ReactorRecord>(&bytes) else { return Ok(()) };
    let modules = record.modules.len();
    record.modules.retain(|module, _| !dirs.contains(normalize(&root.join(module)).as_path()));
    if record.modules.len() < modules {
        fs::write(record_path(cache, key), serde_json::to_vec(&record).map_err(std::io::Error::other)?)?;
    }
    Ok(())
}

fn gone(removed: std::io::Result<()>) -> IdeResult<()> {
    match removed {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, rel: &str, value: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, value).unwrap();
    }

    /// `other` ← nothing, `app` ← `mid` ← `lib`, all under one reactor root.
    fn fixture(root: &Path) -> BuildModel {
        write(
            root,
            "pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging><modules><module>lib</module><module>mid</module><module>app</module><module>other</module></modules></project>"#,
        );
        for (dir, class, deps) in [
            ("lib", "L", ""),
            (
                "mid",
                "M",
                "<dependencies><dependency><groupId>t</groupId><artifactId>lib</artifactId><version>1</version></dependency></dependencies>",
            ),
            (
                "app",
                "A",
                "<dependencies><dependency><groupId>t</groupId><artifactId>mid</artifactId><version>1</version></dependency></dependencies>",
            ),
            ("other", "O", ""),
        ] {
            write(
                root,
                &format!("{dir}/pom.xml"),
                &format!(
                    r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent><artifactId>{dir}</artifactId>{deps}</project>"#
                ),
            );
            write(
                root,
                &format!("{dir}/src/main/java/t/{class}.java"),
                &format!("package t; public class {class} {{}}"),
            );
        }
        BuildModel { maven: Some(maven::load(root)), ..Default::default() }
    }

    fn steps(cache: &Path, root: &Path, model: &BuildModel) -> Option<Vec<BuildStep>> {
        narrow(&mut Narrowing { cache, unchanged: HashSet::new(), left_only: false }, root, model)
    }

    fn narrow(narrowing: &mut Narrowing, root: &Path, model: &BuildModel) -> Option<Vec<BuildStep>> {
        narrowed_maven_steps(
            narrowing,
            root,
            model.maven.as_ref().unwrap(),
            &|p, extra| {
                let mut s = BuildStep::new(&p.command, &["-B"], &subdir(root, &p.dir), Format::Maven);
                s.args.extend(extra.iter().cloned());
                s.args.push("test-compile".into());
                Ok(s)
            },
            &CancellationToken::new(),
        )
        .unwrap()
    }

    fn pl_arg(step: &BuildStep) -> String {
        let i = step.args.iter().position(|a| a == "-pl").unwrap();
        step.args[i + 1].clone()
    }

    #[test]
    fn changed_module_selects_itself_and_transitive_dependents() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        write(root, "lib/src/main/java/t/L.java", "package t; public class L { int x; }");
        let steps = steps(&cache, root, &model).unwrap();
        assert_eq!(steps.len(), 1);
        assert_eq!(pl_arg(&steps[0]), "app,lib,mid");
        assert!(steps[0].args.contains(&"-am".into()));
    }

    #[test]
    fn unchanged_reactor_runs_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        assert!(steps(&cache, root, &model).unwrap().is_empty());
    }

    #[test]
    fn missing_or_corrupt_record_builds_everything() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        assert_eq!(steps(&cache, root, &model).unwrap().len(), 1);
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        fs::create_dir_all(cache.join("menu-build").join("modules")).unwrap();
        fs::write(cache.join("menu-build").join("modules").join("root.json"), b"{not json").unwrap();
        assert_eq!(steps(&cache, root, &model).unwrap().len(), 1);
    }

    #[test]
    fn deleted_output_rebuilds_the_module_without_spreading() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        for out in ["mid/target/classes/t", "other/target/classes"] {
            fs::create_dir_all(root.join(out)).unwrap();
        }
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        fs::remove_dir_all(root.join("mid/target")).unwrap();
        let steps = steps(&cache, root, &model).unwrap();
        assert_eq!(pl_arg(&steps[0]), "app,mid");
    }

    #[test]
    fn mtime_preserved_edit_is_restamped_before_the_build() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let rel = "lib/src/main/java/t/L.java";
        write(root, rel, "package t; public class L { int x; }");
        let mtime = fs::metadata(root.join(rel)).unwrap().modified().unwrap();
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        write(root, rel, "package t; public class L { int z; }");
        fs::File::options().write(true).open(root.join(rel)).unwrap().set_modified(mtime).unwrap();
        assert!(!steps(&cache, root, &model).unwrap().is_empty());
        assert!(fs::metadata(root.join(rel)).unwrap().modified().unwrap() > mtime);
    }

    #[test]
    fn test_scoped_consumers_are_rebuilt_and_version_mismatch_does_not_spread() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(
            root,
            "pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging><modules><module>lib</module><module>tester</module><module>v2</module></modules></project>"#,
        );
        write(
            root,
            "lib/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent><artifactId>lib</artifactId></project>"#,
        );
        write(
            root,
            "tester/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent><artifactId>tester</artifactId><dependencies><dependency><groupId>t</groupId><artifactId>lib</artifactId><version>1</version><scope>test</scope></dependency></dependencies></project>"#,
        );
        write(
            root,
            "v2/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent><artifactId>v2</artifactId><dependencies><dependency><groupId>t</groupId><artifactId>lib</artifactId><version>2</version></dependency></dependencies></project>"#,
        );
        for module in ["lib", "tester", "v2"] {
            write(root, &format!("{module}/src/main/java/t/{module}.java"), "package t;");
        }
        let model = BuildModel { maven: Some(maven::load(root)), ..Default::default() };
        let cache = root.join("cache");
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        write(root, "lib/src/main/java/t/L.java", "package t; public class L {}");
        let steps = steps(&cache, root, &model).unwrap();
        // `tester`'s tests compile against `lib`.
        assert_eq!(pl_arg(&steps[0]), "lib,tester");
    }

    #[test]
    fn root_pom_change_selects_the_whole_reactor() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        write(
            root,
            "pom.xml",
            fs::read_to_string(root.join("pom.xml")).unwrap().replace("<modules>", "<!-- x --><modules>").as_str(),
        );
        let steps = steps(&cache, root, &model).unwrap();
        assert_eq!(steps.len(), 1);
        assert!(!steps[0].args.contains(&"-pl".into()));
    }

    /// A folder of two sibling reactors: `chain` (lib ← mid ← app) and `solo`.
    fn two_reactors(root: &Path) -> BuildModel {
        write(
            root,
            "chain/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>chain</artifactId><version>1</version><packaging>pom</packaging><modules><module>lib</module><module>mid</module><module>app</module></modules></project>"#,
        );
        for (dir, class, deps) in [
            ("lib", "L", ""),
            (
                "mid",
                "M",
                "<dependencies><dependency><groupId>t</groupId><artifactId>lib</artifactId><version>1</version></dependency></dependencies>",
            ),
            (
                "app",
                "A",
                "<dependencies><dependency><groupId>t</groupId><artifactId>mid</artifactId><version>1</version></dependency></dependencies>",
            ),
        ] {
            write(
                root,
                &format!("chain/{dir}/pom.xml"),
                &format!(
                    r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>chain</artifactId><version>1</version></parent><artifactId>{dir}</artifactId>{deps}</project>"#
                ),
            );
            write(
                root,
                &format!("chain/{dir}/src/main/java/t/{class}.java"),
                &format!("package t; public class {class} {{}}"),
            );
        }
        write(
            root,
            "solo/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>solo</artifactId><version>1</version></project>"#,
        );
        write(root, "solo/src/main/java/t/S.java", "package t;");
        BuildModel { maven: Some(maven::load(root)), ..Default::default() }
    }

    #[test]
    fn unrelated_reactors_are_judged_separately() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = two_reactors(root);
        let cache = root.join("cache");
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        write(root, "solo/src/main/java/t/S.java", "package t; public class S {}");
        let steps = steps(&cache, root, &model).unwrap();
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].cwd, subdir(root, "solo"));
    }

    #[test]
    fn files_of_modules_left_out_are_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = two_reactors(root);
        let cache = root.join("cache");
        let unchanged = || {
            let mut narrowing = Narrowing { cache: &cache, unchanged: HashSet::new(), left_only: false };
            narrow(&mut narrowing, root, &model).unwrap();
            let sources =
                ["chain/lib/src/main/java/t/L.java", "chain/app/src/main/java/t/A.java", "solo/src/main/java/t/S.java"];
            sources.map(|file| narrowing.unchanged.contains(&root.join(file)))
        };
        assert_eq!(unchanged(), [false; 3], "no build is recorded yet");
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        assert_eq!(unchanged(), [true; 3]);
        // `app` depends on `mid`, so it is built again too.
        write(root, "chain/mid/src/main/java/t/M.java", "package t; public class M { int x; }");
        assert_eq!(unchanged(), [true, false, true]);
    }

    #[test]
    fn files_a_changed_module_no_longer_builds_are_not_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let pom = |name: &str, build: &str| {
            format!("<project><groupId>t</groupId><artifactId>{name}</artifactId><version>1</version>{build}</project>")
        };
        let shared = "a/src/main/resources/X.java";
        write(root, "a/pom.xml", &pom("a", ""));
        write(root, shared, "class X {}");
        let folder = "<build><sourceDirectory>../a/src/main/resources</sourceDirectory></build>";
        write(root, "b/pom.xml", &pom("b", folder));
        let model = || BuildModel { maven: Some(maven::load(root)), ..Default::default() };
        let cache = root.join("cache");
        record_module_build(&cache, root, &model(), SystemTime::now(), &CancellationToken::new());
        write(root, "b/pom.xml", &pom("b", ""));
        let mut narrowing = Narrowing { cache: &cache, unchanged: HashSet::new(), left_only: false };
        assert_eq!(narrow(&mut narrowing, root, &model()).unwrap().len(), 1);
        assert!(narrowing.unchanged.contains(&root.join("a/pom.xml")), "{:?}", narrowing.unchanged);
        assert!(!narrowing.unchanged.contains(&root.join(shared)));
    }

    #[test]
    fn unchanged_files_outside_the_module_folder_are_normalized() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let pom = "<project><groupId>t</groupId><artifactId>app</artifactId><version>1</version><build><sourceDirectory>../shared</sourceDirectory></build></project>";
        write(root, "app/pom.xml", pom);
        write(root, "shared/t/A.java", "package t; class A {}");
        let model = BuildModel { maven: Some(maven::load(root)), ..Default::default() };
        let cache = root.join("cache");
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        let mut narrowing = Narrowing { cache: &cache, unchanged: HashSet::new(), left_only: false };
        assert!(narrow(&mut narrowing, root, &model).unwrap().is_empty());
        assert!(narrowing.unchanged.contains(&root.join("shared/t/A.java")), "{:?}", narrowing.unchanged);
    }

    #[test]
    fn sibling_reactor_narrows_with_relative_module_selectors() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(
            root,
            "parent/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>../common</module><module>../app</module></modules></project>"#,
        );
        write(
            root,
            "common/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>parent</artifactId><version>1</version><relativePath>../parent/pom.xml</relativePath></parent><artifactId>common</artifactId></project>"#,
        );
        write(
            root,
            "app/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>parent</artifactId><version>1</version><relativePath>../parent/pom.xml</relativePath></parent><artifactId>app</artifactId><dependencies><dependency><groupId>t</groupId><artifactId>common</artifactId><version>1</version></dependency></dependencies></project>"#,
        );
        write(root, "common/src/main/java/t/C.java", "package t; public class C {}");
        write(root, "app/src/main/java/t/A.java", "package t; public class A {}");
        let model = BuildModel { maven: Some(maven::load(root)), ..Default::default() };
        let cache = root.join("cache");
        record_module_build(&cache, root, &model, SystemTime::now(), &CancellationToken::new());
        write(root, "common/src/main/java/t/C.java", "package t; public class C { int x; }");
        let steps = steps(&cache, root, &model).unwrap();
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].cwd, subdir(root, "parent"));
        assert_eq!(pl_arg(&steps[0]), "../app,../common");
        assert!(steps[0].args.contains(&"-am".into()));
    }
}
