use super::*;
use crate::BuildModel;
use std::fs;
use std::sync::Mutex as StdMutex;

const JAR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../java/java-build/openidea-java-build.jar");

fn write(root: &Path, rel: &str, text: &str) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn build_output_tail(events: &[BuildEvent]) -> String {
    let mut lines: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            BuildEvent::Output { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .flat_map(str::lines)
        .rev()
        .take(150)
        .collect();
    lines.reverse();
    lines.join("\n")
}

#[test]
fn build_output_tail_keeps_the_last_150_lines_across_streams() {
    let lines = |range: std::ops::Range<usize>| range.map(|n| n.to_string()).collect::<Vec<_>>().join("\n");
    let events = [
        BuildEvent::Output { text: lines(0..100), stderr: false },
        BuildEvent::Progress { message: "building".into(), fraction: None },
        BuildEvent::Output { text: lines(100..155), stderr: true },
    ];
    assert_eq!(build_output_tail(&events), lines(5..155));
}

#[test]
fn war_web_files_and_build_outputs_do_not_invalidate_the_java_build_model() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    write(
        root,
        "pom.xml",
        "<project><groupId>demo</groupId><artifactId>app</artifactId><version>1</version><packaging>war</packaging></project>",
    );
    let maven = maven::load(root);
    let step = maven_build_step("mvn", &[], root);
    let fingerprint = || {
        model::prepare_fingerprint(
            root,
            &[&maven.projects[0]],
            &step,
            None,
            "test",
            Default::default(),
            &CancellationToken::new(),
        )
        .unwrap()
        .unwrap()
    };
    write(root, "src/main/webapp/index.jsp", "first");
    write(root, "src/main/proto/service.proto", "original");
    let before = fingerprint();
    write(root, "src/main/webapp/index.jsp", "second");
    write(root, "src/main/webapp/css/app.css", "body {}");
    assert!(before == fingerprint());
    // `src` can be a module itself.
    write(root, "src/target/classes/META-INF/NOTICE", "built");
    assert!(before == fingerprint());
    // The Develocity extension writes it while Maven runs.
    write(root, ".mvn/.develocity/develocity-workspace-id", "id");
    assert!(before == fingerprint());
    write(root, ".mvn/maven.config", "-Pdev");
    assert!(before != fingerprint());
    fs::remove_file(root.join(".mvn/maven.config")).unwrap();
    write(root, "src/main/proto/service.proto", "changed");
    assert!(before != fingerprint());
}

#[test]
fn a_model_is_reused_with_the_repository_maven_is_told_to_use() {
    let tmp = tempfile::tempdir().unwrap();
    // The opened folder is a module: `.mvn` is above it.
    let (build, root) = (tmp.path().join("build"), tmp.path().join("build/app"));
    let parent = "<groupId>corp</groupId><artifactId>parent</artifactId><version>1</version>";
    write(
        &root,
        "pom.xml",
        &format!("<project><parent>{parent}<relativePath/></parent><artifactId>app</artifactId></project>"),
    );
    let repo = tmp.path().join("repo");
    write(&repo, "corp/parent/1/parent-1.pom", &format!("<project>{parent}</project>"));
    fs::create_dir_all(tmp.path().join("empty")).unwrap();
    let env = |vars: [Option<String>; 2]| {
        let [opts, args] = vars.map(|value| value.map(Into::into));
        ide_core::project_env::set(&build, vec![("MAVEN_OPTS".into(), opts), ("MAVEN_ARGS".into(), args)]);
    };
    let config = |name: &str, text: &str| write(&build, &format!(".mvn/{name}"), text);
    let model = BuildModel { maven: Some(maven::load(&root)), ..Default::default() };
    let project = &model.maven.as_ref().unwrap().projects[0];
    let fingerprint = |args: &[&str]| {
        let (step, cancel) = (maven_build_step("mvn", args, &root), CancellationToken::new());
        model::prepare_fingerprint(&root, &[project], &step, None, "test", Default::default(), &cancel).unwrap()
    };
    let option = |name: &str| format!("-Dmaven.repo.local={}", tmp.path().join(name).display());

    env([None, None]);
    config("maven.config", "");
    assert!(fingerprint(&[]).is_none(), "the parent isn't in the default repository");
    config("jvm.config", &format!("-Xmx1g {}\n", option("repo")));
    assert!(fingerprint(&[]).is_some(), "jvm.config");
    config("jvm.config", &format!("# {}\n-Xmx1g\n", option("repo")));
    assert!(fingerprint(&[]).is_none(), "a comment");
    config("jvm.config", &option("repo"));
    env([Some(option("empty")), None]);
    assert!(fingerprint(&[]).is_none(), "Maven versions differ in which of the two wins");
    config("jvm.config", "");
    env([Some(option("repo")), None]);
    assert!(fingerprint(&[]).is_some(), "MAVEN_OPTS");
    env([Some(option("empty")), None]);
    config("maven.config", &format!("{}\n", option("repo")));
    assert!(fingerprint(&[]).is_some(), "maven.config wins over MAVEN_OPTS");
    config("maven.config", "-Dmaven.repo.local=../../repo\n");
    assert!(fingerprint(&[]).is_some(), "from the folder Maven runs in");
    env([None, Some(option("empty"))]);
    assert!(fingerprint(&[]).is_none(), "MAVEN_ARGS wins over maven.config");
    env([None, None]);
    let explicit = option("empty");
    assert!(fingerprint(&[&explicit]).is_none(), "the option of the step wins");
    let launch =
        || crate::compile::launch_fingerprint(&root, &model, &root, false, None, &CancellationToken::new()).unwrap();
    assert!(launch().is_some(), "a launch Maven builds");

    // What Maven reads still makes both stale.
    config("maven.config", "-Dmaven.repo.local=../../repo\n-s\n../settings.xml\n");
    write(&build, "settings.xml", "<settings/>");
    let mut before = (fingerprint(&[]).unwrap(), launch().unwrap());
    assert!(before == (fingerprint(&[]).unwrap(), launch().unwrap()));
    let changes: [(&str, &dyn Fn()); 4] = [
        ("parent", &|| {
            write(&repo, "corp/parent/1/parent-1.pom", &format!("<project>{parent}<name>n</name></project>"))
        }),
        ("settings", &|| write(&build, "settings.xml", "<settings><offline/></settings>")),
        ("options", &|| config("maven.config", "-Dmaven.repo.local=../../repo\n-s\n../settings.xml\n-Pdev\n")),
        ("environment", &|| env([None, Some("-Pdev".into())])),
    ];
    for (what, change) in changes {
        change();
        let after = (fingerprint(&[]).unwrap(), launch().unwrap());
        assert!(before.0 != after.0, "the model after {what}");
        assert!(before.1 != after.1, "the launch after {what}");
        before = after;
    }
    ide_core::project_env::remove(&build);
}

#[test]
fn maven_resources_select_projects_by_coordinates_not_by_basedir() {
    // Maven reports absolute basedirs whose spelling can differ from the opened folder on Windows
    // (`D:/worktree/jxc/organ` against `d:\\worktree\\jxc`); coordinates always name a reactor project.
    let project = |dir: &str, artifact: &str| ProjectModel {
        dir: PathBuf::from(dir),
        group_id: "org.starry".into(),
        artifact_id: artifact.into(),
        ..Default::default()
    };
    let projects = [
        project("D:/worktree/jxc/organ", "organ"),
        project("D:/worktree/jxc", "cloud"),
        project("D:/worktree/jxc/organ", "organ"),
    ];
    assert_eq!(maven_project_selection(projects.iter()), "org.starry:cloud,org.starry:organ");
}

#[test]
fn maven_compile_goal_overrides_apply_to_cached_models_and_can_be_removed() {
    let goal = "org.apache.maven.plugins:maven-jar-plugin:jar";
    let project = ProjectModel {
        artifact_id: "app".into(),
        other_compilers: vec![format!("{goal}@default-jar"), format!("{goal}@extra-jar")],
        ..Default::default()
    };
    let cached: ProjectModel = serde_json::from_str(&serde_json::to_string(&project).unwrap()).unwrap();
    assert!(cached.unsupported(false, &[]).unwrap().contains(goal));
    assert_eq!(cached.unsupported(false, &[goal.into()]), None);
    assert_eq!(cached.unsupported(false, &[format!(" {goal} ")]), None);
    assert!(cached.unsupported(false, &[]).unwrap().contains(goal));
    assert_eq!(cached.other_compilers, project.other_compilers);
}

#[test]
fn maven_compile_goal_overrides_match_exact_goals_and_keep_other_executions() {
    let jar = "org.apache.maven.plugins:maven-jar-plugin:jar";
    let kotlin = "org.jetbrains.kotlin:kotlin-maven-plugin:compile";
    let mut project = ProjectModel {
        artifact_id: "app".into(),
        other_compilers: vec![format!("{jar}@default-jar")],
        ..Default::default()
    };
    for unmatched in [
        "",
        "*",
        "org.apache.maven.plugins:maven-jar-plugin",
        "maven-jar-plugin:jar",
        "org.apache.maven.plugins:maven-jar-plugin:test-jar",
        "org.apache.maven.plugins:*:jar",
    ] {
        assert!(project.unsupported(false, &[unmatched.into()]).is_some(), "{unmatched}");
    }
    project.other_compilers.push(format!("{kotlin}@compile"));
    let reason = project.unsupported(false, &[jar.into()]).unwrap();
    assert!(reason.contains(kotlin));
    assert!(!reason.contains(jar));
}

#[test]
fn maven_compile_goal_overrides_do_not_affect_gradle_or_other_safety_checks() {
    let goal = "org.apache.maven.plugins:maven-jar-plugin:jar";
    let ignored = [goal.into()];
    let mut project = ProjectModel {
        artifact_id: "app".into(),
        other_compilers: vec![format!("{goal}@default-jar")],
        ..Default::default()
    };
    project.gradle_path = Some(":app".into());
    assert!(project.unsupported(false, &ignored).is_some());
    project.gradle_path = None;
    project.problems.push("unresolved dependency".into());
    assert!(project.unsupported(false, &ignored).unwrap().contains("unresolved dependency"));
    project.problems.clear();
    project.test_generators.push("org.example:generator:test@tests".into());
    assert_eq!(project.unsupported(false, &ignored), None);
    assert!(project.unsupported(true, &ignored).unwrap().contains("generates test sources"));
    project.test_generators.clear();
    project.main.compiler = Some(CompilerConfig { compiler_id: Some("eclipse".into()), ..Default::default() });
    assert!(project.unsupported(false, &ignored).unwrap().contains("eclipse"));
    project.main.compiler = Some(CompilerConfig { multi_release_output: Some(true), ..Default::default() });
    assert!(project.unsupported(false, &ignored).unwrap().contains("multi-release"));
    project.main.compiler =
        Some(CompilerConfig { processor_path_error: Some("missing processor".into()), ..Default::default() });
    assert!(project.unsupported(false, &ignored).unwrap().contains("missing processor"));
}

/// A reactor module that only reaches another one through `-processorpath`: javac loads the
/// processor from that folder, so it has to be compiled before its consumer, whether the processor
/// is the last one of a chain or the middle one (#8976).
#[test]
fn launch_projects_compile_reactor_annotation_processors_before_their_consumers() {
    let set = |output: &str, processor_path: &[&str]| SourceSet {
        output: PathBuf::from(output),
        compiler: (!processor_path.is_empty()).then(|| CompilerConfig {
            processor_path: Some(processor_path.iter().map(PathBuf::from).collect()),
            ..Default::default()
        }),
        ..Default::default()
    };
    let project = |dir: &str, artifact: &str, main: SourceSet| ProjectModel {
        dir: PathBuf::from(dir),
        artifact_id: artifact.into(),
        main,
        test: set(&format!("{dir}/test-classes"), &[]),
        ..Default::default()
    };
    // `base` generates code `i18n` reads, and `app` compiles with `i18n` as its processor only:
    // nothing on its classpath names either processor, so neither edge existed before.
    let base = project("/r/base", "base-processor", set("/r/base/classes", &[]));
    let i18n = project("/r/i18n", "i18n-processor", set("/r/i18n/classes", &["/r/base/classes"]));
    let lib = project("/r/lib", "lib", set("/r/lib/classes", &[]));
    let app = project("/r/app", "app", set("/r/app/classes", &["/r/i18n/classes"]));
    let app = ProjectModel { main: SourceSet { classpath: vec![PathBuf::from("/r/lib/classes")], ..app.main }, ..app };
    let model = ReactorModel { version: 1, projects: vec![app.clone(), i18n.clone(), base.clone(), lib.clone()] };

    let compile_order = |target: &ProjectModel, test: bool| -> Vec<String> {
        launch_projects(&model, target, test).iter().map(|(p, t)| format!("{}:{t}", p.artifact_id)).collect()
    };
    let members = |order: &[String]| {
        let mut sorted = order.to_vec();
        sorted.sort();
        sorted
    };
    let before = |order: &[String], dependency: &str, consumer: &str| {
        let index = |name: &str| order.iter().position(|p| p == name).unwrap();
        assert!(index(dependency) < index(consumer), "{dependency} compiled after {consumer}: {order:?}");
    };

    // `app` compiles with `i18n`, which reads `base`'s generated code: neither processor is on
    // `app`'s classpath, so both edges have to come from the processor path.
    let order = compile_order(&app, false);
    assert_eq!(members(&order), ["app:false", "base-processor:false", "i18n-processor:false", "lib:false"]);
    before(&order, "base-processor:false", "i18n-processor:false");
    before(&order, "i18n-processor:false", "app:false");
    before(&order, "lib:false", "app:false");
    // A processor that is also on the classpath is compiled once.
    let both = ProjectModel {
        main: SourceSet {
            classpath: vec![PathBuf::from("/r/lib/classes"), PathBuf::from("/r/i18n/classes")],
            ..app.main.clone()
        },
        ..app.clone()
    };
    assert_eq!(members(&compile_order(&both, false)), members(&order));
    // The test source set has its own processor path, compiled before the tests.
    let app = ProjectModel { test: set("/r/app/test-classes", &["/r/i18n/classes"]), ..app };
    let order = compile_order(&app, true);
    assert_eq!(members(&order), ["app:false", "app:true", "base-processor:false", "i18n-processor:false", "lib:false"]);
    before(&order, "app:false", "app:true");
    before(&order, "i18n-processor:false", "app:true");
}

/// A JDK (`JAVA_HOME`) and Maven on the search path, else `None` (the test is skipped).
fn tools() -> Option<(PathBuf, PathBuf)> {
    let home = std::env::var_os("JAVA_HOME").map(PathBuf::from).filter(|h| h.join("bin").is_dir())?;
    let mvn = ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path())?;
    Some((home, mvn))
}

const ROOT_POM: &str = include_str!("../../tests/fixtures/jbuild-maven/pom.xml");
const LIB_POM: &str = include_str!("../../tests/fixtures/jbuild-maven/lib/pom.xml");
const APP_POM: &str = include_str!("../../tests/fixtures/jbuild-maven/app/pom.xml");

/// A `lib` ← `app` reactor built by the IDE's Java build with a real Maven and JDK.
struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    cache: PathBuf,
    model: BuildModel,
    /// Where the build keeps its state under the cache (`Reactor::key`).
    key: &'static str,
    service: JavaBuildService,
    events: StdMutex<Vec<BuildEvent>>,
}

impl Fixture {
    fn new(files: &[(&str, &str)]) -> Option<Self> {
        let Some((home, mvn)) = tools() else {
            eprintln!("skipped: needs JAVA_HOME and mvn");
            return None;
        };
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for (rel, text) in
            [("pom.xml", ROOT_POM), ("lib/pom.xml", LIB_POM), ("app/pom.xml", APP_POM)].iter().chain(files)
        {
            write(&root, rel, text);
        }
        let cache = root.join(".cache");
        let mut model = crate::load(&root, &cache, None);
        for p in &mut model.maven.as_mut().unwrap().projects {
            p.command = mvn.to_string_lossy().into_owned();
            p.env.insert("JAVA_HOME".into(), home.to_string_lossy().into_owned());
        }
        Some(Fixture {
            _tmp: tmp,
            root,
            cache,
            model,
            key: "",
            service: JavaBuildService::default(),
            events: StdMutex::default(),
        })
    }

    /// The same `lib` ← `app` build with Gradle (`OPENIDEA_TEST_GRADLE`, else `gradle` on the
    /// search path).
    fn gradle(files: &[(&str, &str)]) -> Option<Self> {
        let home = std::env::var_os("JAVA_HOME").map(PathBuf::from).filter(|h| h.join("bin").is_dir());
        let gradle = std::env::var_os("OPENIDEA_TEST_GRADLE")
            .map(PathBuf::from)
            .or_else(|| ide_core::process::find_executable("gradle", &ide_core::tool_path::search_path()));
        let (Some(home), Some(gradle)) = (home, gradle) else {
            eprintln!("skipped: needs JAVA_HOME and gradle (OPENIDEA_TEST_GRADLE)");
            return None;
        };
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let build = [
            // A persistent Gradle daemon can keep the fixture's output pipes open on Windows.
            ("gradle.properties", "org.gradle.daemon=false\n"),
            ("settings.gradle", "rootProject.name = 'root'\ninclude 'lib', 'app'\n"),
            (
                "build.gradle",
                "subprojects {\n  apply plugin: 'java'\n  group = 't'\n  tasks.withType(JavaCompile).configureEach { if (options.hasProperty('release')) options.release = 11; options.encoding = 'UTF-8' }\n}\n",
            ),
            ("lib/build.gradle", ""),
            (
                "app/build.gradle",
                "dependencies { implementation project(':lib') }\nprocessResources { filesMatching('*.properties') { expand(version: '1') } }\n",
            ),
        ];
        for (rel, text) in build.iter().chain(files) {
            write(&root, rel, text);
        }
        let cache = root.join(".cache");
        let mut model = crate::load(&root, &cache, None);
        assert_eq!(model.gradle.len(), 1, "{model:?}");
        let g = &mut model.gradle[0];
        g.command = gradle.to_string_lossy().into_owned();
        g.env.insert("JAVA_HOME".into(), home.to_string_lossy().into_owned());
        Some(Fixture {
            _tmp: tmp,
            root,
            cache,
            model,
            key: "_gradle",
            service: JavaBuildService::default(),
            events: StdMutex::default(),
        })
    }

    fn write(&self, rel: &str, text: &str) {
        write(&self.root, rel, text);
    }

    /// The incremental state files under the cache, for an assertion's message.
    fn build_states(&self) -> String {
        fn walk(dir: &Path, out: &mut String) {
            for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, out);
                } else if let Ok(text) = fs::read_to_string(&path)
                    && text.contains("generated")
                {
                    let text: String = text.chars().take(8000).collect();
                    out.push_str(&format!("{}: {text}\n", path.display()));
                }
            }
        }
        let mut out = String::new();
        walk(&self.cache, &mut out);
        out
    }

    /// `<groupId>.<artifactId>/classes/…` in the project's output folder.
    fn out(&self, rel: &str) -> PathBuf {
        let Some(maven) = &self.model.maven else { return model::output_root(&self.cache, self.key).join(rel) };
        let (project, rel) = rel.split_once('/').unwrap();
        let project = maven.projects.iter().find(|p| format!("{}.{}", p.group_id, p.artifact_id) == project).unwrap();
        subdir(&self.root, &project.dir).join("target").join(rel)
    }

    /// Builds the launch of `app` (its tests when `test`).
    fn launch(&self, test: bool) -> LaunchOutputs {
        self.build(Target::Launch { module: &self.root.join("app"), test, include_provided: false })
    }

    fn build(&self, target: Target) -> LaunchOutputs {
        match self.try_build(target, &[]) {
            Ok(Built::Done(outputs)) => outputs,
            Ok(Built::Unsupported(reason)) => {
                let output = build_output_tail(&self.events.lock().unwrap());
                panic!("unsupported: {reason}\n{output}");
            }
            Err(e) => panic!("{e:?}"),
        }
    }

    fn try_build(&self, target: Target, ignored_maven_compile_goals: &[String]) -> IdeResult<Built> {
        let on_event = |e: BuildEvent| self.events.lock().unwrap().push(e);
        self.java_build(ignored_maven_compile_goals).build(
            target,
            BuildKind::Build,
            &CancellationToken::new(),
            &on_event,
        )
    }

    fn java_build<'a>(&'a self, ignored_maven_compile_goals: &'a [String]) -> JavaBuild<'a> {
        JavaBuild {
            root: &self.root,
            model: &self.model,
            cache: &self.cache,
            jar: Path::new(JAR),
            jar_version: "test",
            local_repo: None,
            ignored_maven_compile_goals,
            javac_heap_mb: None,
            javac_vm_options: &[],
            service: &self.service,
            jdk: &|_| None,
            fallback_encoding: None,
        }
    }

    /// The steps of the launch builds since the last call.
    fn steps(&self) -> Vec<String> {
        self.events
            .lock()
            .unwrap()
            .drain(..)
            .filter_map(|e| match e {
                BuildEvent::Step { command, .. } => Some(command),
                _ => None,
            })
            .collect()
    }

    /// Builds and returns the steps it took, which must succeed.
    fn steps_of_launch(&self) -> Vec<String> {
        self.steps();
        let built = self.launch(false);
        assert_eq!(built.failure, None, "{:?}", built.messages);
        self.steps()
    }
}

/// Maven 3 looks for the parent in the repositories only, even from the project that lists the module.
#[test]
fn modules_find_their_parent_without_a_relative_path_or_an_installed_copy() {
    // A group of its own, so that no `root` a test or a person installed is found.
    let detached =
        |pom: &str| pom.replace("<groupId>t<", "<groupId>t.detached<").replace("</parent>", "<relativePath/></parent>");
    let root = |from: &str| detached(ROOT_POM).replace("<properties>", &format!("<properties><from>{from}</from>"));
    let Some(mut f) = Fixture::new(&[
        ("pom.xml", &root("project")),
        ("lib/pom.xml", &detached(LIB_POM)),
        ("app/pom.xml", &detached(APP_POM)),
        ("lib/src/main/java/l/L.java", "package l;\npublic class L { public static int one() { return 1; } }\n"),
        ("app/src/main/java/a/A.java", "package a;\npublic class A { int one = l.L.one(); }\n"),
        ("app/src/main/resources/a.txt", "1 ${from}"),
    ]) else {
        return;
    };
    let resource = |f: &Fixture| fs::read_to_string(f.out("t.detached.app/classes/a.txt")).unwrap();
    let steps = f.steps_of_launch();
    assert!(steps.iter().any(|s| s.starts_with("javac app")), "{steps:?}");
    assert_eq!(resource(&f), "1 project");
    // Maven would take an installed one: only Maven knows when there is one.
    assert_eq!(f.steps_of_launch().len(), 1);
    f.write("app/src/main/resources/a.txt", "2 ${from}");
    assert_eq!(f.steps_of_launch().len(), 1);
    assert_eq!(resource(&f), "2 project");
    // Left to Maven.
    let app = f.root.join("app");
    let built =
        crate::compile::build_for_launch(&f.root, &f.model, &app, true, BuildKind::Build, &Default::default(), &|_| {});
    assert_eq!(built.unwrap().failure, None);

    // An installed one wins, in whichever repository Maven has it.
    let user_repo = dirs::home_dir().unwrap().join(".m2/repository");
    let tail = f.root.join(".tail");
    for p in &mut f.model.maven.as_mut().unwrap().projects {
        p.options.push(format!("-Dmaven.repo.local={}", f.root.join(".repo").display()));
        p.options.push(format!("-Dmaven.repo.local.tail={},{}", tail.display(), user_repo.display()));
    }
    f.write("app/src/main/resources/a.txt", "3 ${from}");
    f.steps_of_launch();
    assert_eq!(resource(&f), "3 project");
    f.write(".tail/t/detached/root/1/root-1.pom", &root("installed"));
    f.steps_of_launch();
    assert_eq!(resource(&f), "3 installed");
}

/// The IDE reads the POM that `relativePath` leads to, which has another version, so it doesn't tell
/// that the open parent is used, nor that Maven has an installed one in a repository the IDE doesn't know.
#[test]
fn a_build_with_an_open_parent_is_not_reused_once_the_parent_is_installed() {
    let parent = |version: &str, from: &str, modules: &str| {
        ROOT_POM
            .replace("<groupId>t<", "<groupId>t.open<")
            .replace("<version>1<", &format!("<version>{version}<"))
            .replace("<module>lib</module>", "")
            .replace("<module>app</module>", modules)
            .replace("<properties>", &format!("<properties><from>{from}</from>"))
    };
    let app = LIB_POM.replace("<groupId>t<", "<groupId>t.open<").replace("<artifactId>lib<", "<artifactId>app<");
    let Some(mut f) = Fixture::new(&[
        ("pom.xml", &parent("2", "other", "<module>app</module><module>parent</module>")),
        ("parent/pom.xml", &parent("1", "open", "")),
        ("app/pom.xml", &app),
        ("app/src/main/java/a/A.java", "package a;\npublic class A {}\n"),
    ]) else {
        return;
    };
    let user_repo = dirs::home_dir().unwrap().join(".m2/repository");
    let tail = f.root.join(".tail");
    for p in &mut f.model.maven.as_mut().unwrap().projects {
        p.options.push(format!("-Dmaven.repo.local={}", f.root.join(".repo").display()));
        p.options.push(format!("-Dmaven.repo.local.tail={},{}", tail.display(), user_repo.display()));
    }
    f.steps_of_launch();
    assert_eq!(f.steps_of_launch().len(), 1, "the open parent is in use");
    f.write(".tail/t/open/root/1/root-1.pom", &parent("1", "installed", ""));
    f.steps_of_launch();
    assert!(f.steps_of_launch().is_empty(), "with an installed one it is reused as before");
}

#[test]
fn maven_application_launch_compiles_only_the_reactor_test_jar_producer() {
    let parent = ROOT_POM.replace("</modules>", "<module>fixtures</module></modules>");
    let fixtures = APP_POM
        .replace("<artifactId>app</artifactId>", "<artifactId>fixtures</artifactId><version>3.1.0-local</version>")
        .replace(
            "</build>",
            "<plugins><plugin><artifactId>maven-jar-plugin</artifactId><version>3.4.2</version>
             <executions><execution><phase>package</phase><goals><goal>test-jar</goal></goals></execution></executions>
             </plugin></plugins></build>",
        );
    let app = APP_POM.replace(
        "</dependencies>",
        "<dependency><groupId>t</groupId><artifactId>fixtures</artifactId><version>3.1.0-local</version>
         <type>test-jar</type><scope>test</scope></dependency></dependencies>",
    );
    let Some(f) = Fixture::new(&[
        ("pom.xml", &parent),
        ("fixtures/pom.xml", &fixtures),
        ("fixtures/src/test/java/Helper.java", "public class Helper { Lib lib; }"),
        ("lib/src/main/java/Lib.java", "public class Lib {}"),
        ("lib/src/test/java/Bad.java", "class Bad { Missing error; }"),
        ("app/pom.xml", &app),
        ("app/src/main/java/App.java", "class App { Lib lib; }"),
        ("app/src/test/java/Bad.java", "class Bad { Missing error; }"),
    ]) else {
        return;
    };
    let module = f.root.join("app");
    let cancel = CancellationToken::new();
    let built = crate::compile::build_for_launch(&f.root, &f.model, &module, false, BuildKind::Build, &cancel, &|_| {})
        .unwrap();
    assert_eq!(built.failure, None);
    assert!(module.join("target/classes/App.class").is_file());
    assert!(f.root.join("fixtures/target/test-classes/Helper.class").is_file());
    assert!(!f.root.join("fixtures/target/fixtures-3.1.0-local-tests.jar").exists());
    let cp =
        crate::compile::module_classpath(&f.root, &f.model, &module, false, false, None, &f.cache, &cancel).unwrap();
    assert!(!cp.contains("test-classes"), "{cp}");
}

/// An execution of `plugin` (`artifact:version:goal`) in `phase`, `body` being its configuration
/// and the plugin's own dependencies.
fn early_plugin(plugin: &str, phase: &str, body: &str) -> String {
    let [artifact, version, goal] = plugin.split(':').collect::<Vec<_>>()[..] else { panic!("{plugin}") };
    let group = if artifact.starts_with("jacoco") { "org.jacoco" } else { "org.apache.maven.plugins" };
    format!(
        "<plugin><groupId>{group}</groupId><artifactId>{artifact}</artifactId><version>{version}</version>\
         <executions><execution><id>early</id><phase>{phase}</phase><goals><goal>{goal}</goal></goals></execution>\
         </executions>{body}</plugin>"
    )
}

/// The `lib` ← `app` reactor with `plugins` in each POM. Its group is its own, so that no `lib` a
/// test or a person installed is found.
fn uninstalled(lib_plugins: &str, app_plugins: &str, files: &[(&str, &str)]) -> Option<Fixture> {
    let group = |pom: &str| pom.replace("<groupId>t</groupId>", "<groupId>t.uninstalled</groupId>");
    let lib =
        group(LIB_POM).replace("</project>", &format!("<build><plugins>{lib_plugins}</plugins></build></project>"));
    let app = group(APP_POM).replace("</build>", &format!("<plugins>{app_plugins}</plugins></build>"));
    let poms = [("pom.xml", &*group(ROOT_POM)), ("lib/pom.xml", &*lib), ("app/pom.xml", &*app)];
    Fixture::new(&[&poms, files].concat())
}

/// Builds with a local repository of the fixture's own, filled by `install_maven_artifact`.
fn own_repository(f: &mut Fixture) -> PathBuf {
    let repo = f.root.join(".repo");
    let user_repo = dirs::home_dir().unwrap().join(".m2/repository");
    for p in &mut f.model.maven.as_mut().unwrap().projects {
        p.options.push(format!("-Dmaven.repo.local={}", repo.display()));
        p.options.push(format!("-Dmaven.repo.local.tail={}", user_repo.display()));
    }
    repo
}

const GENERATE: &str = "<configuration><target><echo file=\"${project.build.directory}/gen/l/G.java\" \
     message=\"package l; public class G { public static String name() { return &quot;generated&quot;; } }\"/>\
     </target></configuration>";
const ADD_GENERATED: &str = "<plugin><groupId>org.codehaus.mojo</groupId><artifactId>build-helper-maven-plugin</artifactId>\
     <version>3.6.0</version><executions><execution><id>add</id><phase>generate-sources</phase><goals><goal>add-source</goal>\
     </goals><configuration><sources><source>${project.build.directory}/gen</source></sources></configuration></execution>\
     </executions></plugin>";

/// #13612: the Apache parent POM makes Maven resolve the dependencies while it processes resources,
/// before anything is compiled.
#[test]
fn a_launch_builds_uninstalled_modules_that_maven_resolves_before_they_compile() {
    let goals = [
        early_plugin(
            // It resolves the dependencies again while it runs, on threads of Maven's own.
            "maven-remote-resources-plugin:1.5:process",
            "generate-resources",
            "<configuration><resourceBundles><resourceBundle>org.apache:apache-jar-resource-bundle:1.4</resourceBundle>\
             </resourceBundles></configuration>",
        ),
        early_plugin(
            "maven-enforcer-plugin:3.5.0:enforce",
            "validate",
            "<configuration><rules><requireMavenVersion><version>3</version></requireMavenVersion></rules></configuration>",
        ),
        early_plugin("maven-dependency-plugin:3.8.1:properties", "initialize", ""),
        early_plugin("jacoco-maven-plugin:0.8.13:prepare-agent", "initialize", ""),
    ];
    let lib = early_plugin("maven-antrun-plugin:3.1.0:run", "generate-sources", GENERATE) + ADD_GENERATED;
    let lib_source = |text: &str| {
        format!("package l;\npublic class L {{ public static String name() {{ return \"{text} \" + G.name(); }} }}\n")
    };
    let app = "package a;\npublic class A { public static void main(String[] args) throws Exception {\n\
        System.out.println(l.L.name() + \" \" + new String(A.class.getResourceAsStream(\"/a.txt\").readAllBytes())); } }\n";
    let Some(f) = uninstalled(
        &lib,
        &goals.concat(),
        &[
            ("lib/src/main/java/l/L.java", &lib_source("first")),
            ("app/src/main/java/a/A.java", app),
            ("app/src/main/resources/a.txt", "${project.version}"),
        ],
    ) else {
        return;
    };
    assert_eq!(launch_output(&f), "first generated 1");
    assert!(f.root.join("app/target/classes/META-INF/DEPENDENCIES").is_file(), "the resources Maven adds");
    assert_eq!(f.steps_of_launch(), Vec::<String>::new(), "nothing changed");
    f.write("lib/src/main/java/l/L.java", &lib_source("second"));
    assert_eq!(launch_output(&f), "second generated 1");
    assert!(f.steps().iter().all(|s| s.starts_with("javac")), "a source needs no Maven");

    // Another version, as a branch switch brings: nothing of the last one is used.
    for pom in ["pom.xml", "lib/pom.xml", "app/pom.xml"] {
        let text = fs::read_to_string(f.root.join(pom)).unwrap();
        f.write(
            pom,
            &text.replacen("<version>1</version>", "<version>2</version>", if pom == "app/pom.xml" { 2 } else { 1 }),
        );
    }
    assert_eq!(launch_output(&f), "second generated 2");
}

/// The processor is compiled before the module it generates a source for, and again when it changes.
#[test]
fn a_launch_runs_the_annotation_processor_of_an_uninstalled_module() {
    let resolves = early_plugin("maven-dependency-plugin:3.8.1:properties", "initialize", "");
    let Some(f) = uninstalled(
        "",
        &resolves,
        &[
            ("lib/src/main/java/proc/P.java", &generating_processor("\"first\"")),
            ("lib/src/main/resources/META-INF/services/javax.annotation.processing.Processor", "proc.P\n"),
            (
                "app/src/main/java/a/A.java",
                "package a;\npublic class A { public static void main(String[] args) { System.out.println(Gen.TEXT); } }\n",
            ),
        ],
    ) else {
        return;
    };
    let lib = fs::read_to_string(f.root.join("lib/pom.xml")).unwrap();
    let off = "<properties><maven.compiler.proc>none</maven.compiler.proc></properties><build>";
    f.write("lib/pom.xml", &lib.replace("<build>", off));
    assert_eq!(launch_output(&f), "first");
    f.write("lib/src/main/java/proc/P.java", &generating_processor("\"second\""));
    assert_eq!(launch_output(&f), "second");
}

/// The classes a goal would use don't exist in the prepare run, or are old: the module is left to
/// Maven, which compiles them first.
#[test]
fn leaves_a_launch_to_maven_when_a_goal_uses_the_classes_of_an_uninstalled_module() {
    let resolves = early_plugin("maven-dependency-plugin:3.8.1:properties", "initialize", "");
    let on_lib = "<dependencies><dependency><groupId>t.uninstalled</groupId><artifactId>lib</artifactId>\
        <version>1</version></dependency></dependencies>";
    let cases = [
        (
            "a goal reads the class path",
            String::new(),
            early_plugin(
                "maven-antrun-plugin:3.1.0:run",
                "generate-sources",
                "<configuration><target><echo message=\"run\"/></target></configuration>",
            ),
        ),
        (
            "a goal copies the jars",
            String::new(),
            early_plugin("maven-dependency-plugin:3.8.1:copy-dependencies", "generate-resources", ""),
        ),
        (
            "a goal resolves the module by itself",
            String::new(),
            early_plugin(
                "maven-dependency-plugin:3.8.1:copy",
                "generate-resources",
                "<configuration><artifactItems><artifactItem><groupId>t.uninstalled</groupId><artifactId>lib</artifactId>\
                 <version>1</version></artifactItem></artifactItems></configuration>",
            ),
        ),
        (
            "a goal reads the module's folder",
            early_plugin(
                "maven-remote-resources-plugin:3.1.0:bundle",
                "generate-resources",
                "<configuration><includes><include>**/*.txt</include></includes></configuration>",
            ),
            early_plugin(
                "maven-remote-resources-plugin:3.1.0:process",
                "generate-resources",
                "<configuration><resourceBundles><resourceBundle>t.uninstalled:lib:1</resourceBundle></resourceBundles>\
                 </configuration>",
            ),
        ),
        (
            "a plugin runs with the module on its class path",
            String::new(),
            format!(
                "{resolves}{}",
                early_plugin("maven-resources-plugin:3.4.0:resources", "process-resources", on_lib)
            ),
        ),
        (
            "a rule of a goal reads the jars",
            String::new(),
            early_plugin(
                "maven-enforcer-plugin:3.5.0:enforce",
                "validate",
                "<configuration><rules><banDuplicateClasses/></rules></configuration><dependencies><dependency>\
                 <groupId>org.codehaus.mojo</groupId><artifactId>extra-enforcer-rules</artifactId>\
                 <version>1.12.1</version></dependency></dependencies>",
            ),
        ),
        (
            "a goal forks others",
            String::new(),
            format!("{resolves}{}", early_plugin("maven-source-plugin:3.2.1:jar", "process-resources", "")),
        ),
    ];
    for (case, lib, app) in cases {
        let Some(f) = uninstalled(
            &lib,
            &app,
            &[
                ("lib/src/main/java/l/L.java", "package l;\npublic class L { }\n"),
                ("lib/src/main/resources/r.txt", "r"),
                ("app/src/main/java/a/A.java", "package a;\npublic class A { l.L l; }\n"),
            ],
        ) else {
            return;
        };
        let target = f.root.join("app");
        let launch = || f.try_build(Target::Launch { module: &target, test: false, include_provided: false }, &[]);
        // Nothing compiled, then the classes of an earlier build.
        for round in ["fresh", "stale"] {
            match launch().unwrap() {
                Built::Unsupported(_) => {
                    let output = build_output_tail(&f.events.lock().unwrap());
                    let missing =
                        output.lines().any(|l| l.contains("[ERROR]") && l.contains("t.uninstalled:lib:jar:1"));
                    // Given the folder, `copy` would reject it even when a repository has the jar.
                    assert!(missing && !output.contains("not been packaged yet"), "{case}, {round}: {output}");
                }
                Built::Done(built) => panic!("{case}, {round}: built by the IDE: {:?}", built.messages),
            }
            f.write("lib/target/classes/l/L.class", "old");
        }
    }
}

/// `core` isn't installed. The goal gets it through the installed jar of `lib`, or runs with it on
/// the plugin's own class path: of `app`, or of `lib`, which misses no module as a dependency.
#[test]
fn leaves_a_launch_to_maven_when_a_goal_reaches_an_uninstalled_module_indirectly() {
    let group = |pom: &str| pom.replace("<groupId>t</groupId>", "<groupId>t.uninstalled</groupId>");
    let on = |artifact: &str| {
        format!(
            "<dependencies><dependency><groupId>t.uninstalled</groupId><artifactId>{artifact}</artifactId>\
             <version>1</version></dependency></dependencies>"
        )
    };
    let run = "<configuration><target><echo message=\"run\"/></target></configuration>";
    let antrun = early_plugin("maven-antrun-plugin:3.1.0:run", "generate-sources", run);
    let resolves = early_plugin("maven-dependency-plugin:3.8.1:properties", "initialize", "");
    let resources =
        |artifact: &str| early_plugin("maven-resources-plugin:3.4.0:resources", "process-resources", &on(artifact));
    let root = group(ROOT_POM).replace("<module>lib</module>", "<module>core</module><module>lib</module>");
    let core = group(LIB_POM).replace("<artifactId>lib</artifactId>", "<artifactId>core</artifactId>");
    let lib = group(LIB_POM);
    let lib_on_core = lib.replace("</project>", &format!("{}</project>", on("core")));
    let lib_runs_core =
        lib.replace("</project>", &format!("<build><plugins>{}</plugins></build></project>", resources("core")));
    let tool = lib_on_core.replace("<artifactId>lib</artifactId>", "<artifactId>tool</artifactId>");
    let cases = [
        ("a dependency of an installed module", "core", &lib_on_core, antrun, vec![("lib", &lib_on_core)]),
        ("the plugin of a module that misses none", "core", &lib_runs_core, resolves.clone(), vec![]),
        // Maven stops at the module's own dependency, as nothing is resolved from folders.
        (
            "a dependency of a plugin's dependency",
            "lib",
            &lib,
            format!("{resolves}{}", resources("tool")),
            vec![("tool", &tool)],
        ),
    ];
    for (case, missing, lib, app, installed) in cases {
        let files = [
            ("pom.xml", &*root),
            ("core/pom.xml", &*core),
            ("lib/pom.xml", &**lib),
            ("app/src/main/java/a/A.java", "package a;\npublic class A { }\n"),
        ];
        let Some(mut f) = uninstalled("", &app, &files) else { return };
        let repo = own_repository(&mut f);
        let parent = ["core", "lib", "app"]
            .iter()
            .fold(root.clone(), |pom, module| pom.replace(&format!("<module>{module}</module>"), ""));
        // Installing these resolves `core`, which is taken away again.
        for (name, pom) in [("root", &parent), ("core", &core)].into_iter().chain(installed) {
            let alone =
                pom.replace("<version>1</version>\n  </parent>", "<version>1</version><relativePath/></parent>");
            if !install_maven_artifact(&f, name, &alone, &[]) {
                eprintln!("skipped: mvn install failed (offline?)");
                return;
            }
        }
        fs::remove_dir_all(repo.join("t/uninstalled/core")).unwrap();
        let target = f.root.join("app");
        for round in ["fresh", "stale"] {
            let launch = Target::Launch { module: &target, test: false, include_provided: false };
            let built = f.try_build(launch, &[]).unwrap();
            let output = build_output_tail(&f.events.lock().unwrap());
            // Maven names its path when the repository lists the groups it has.
            let named =
                [format!("t.uninstalled:{missing}:jar:1"), format!("t/uninstalled/{missing}/1/{missing}-1.jar")];
            assert!(
                matches!(built, Built::Unsupported(_)) && named.iter().any(|n| output.contains(n)),
                "{case}, {round}: {output}"
            );
            f.write("core/target/classes/c/C.class", "old");
        }
    }
}

/// The IDE can't build it anyway: the prepare run ends where Maven misses the module, not after
/// all the work. Only what the launch compiles counts, without the goals the user ignores.
#[test]
fn leaves_a_launch_to_maven_early_when_another_plugin_compiles_its_classes() {
    let enhances = early_plugin(
        "maven-antrun-plugin:3.1.0:run",
        "process-classes",
        "<configuration><target><echo message=\"run\"/></target></configuration>",
    );
    let resolves = early_plugin("maven-dependency-plugin:3.8.1:properties", "initialize", "");
    let Some(f) = uninstalled(
        "",
        &(resolves + &enhances),
        &[
            ("lib/src/main/java/l/L.java", "package l;\npublic class L { }\n"),
            ("app/src/main/java/a/A.java", "package a;\npublic class A { l.L l; }\n"),
        ],
    ) else {
        return;
    };
    let (app, lib) = (f.root.join("app"), f.root.join("lib"));
    let launch = |module| Target::Launch { module, test: false, include_provided: false };
    for target in [launch(&app), Target::Module(&app), Target::Project] {
        match f.try_build(target, &[]).unwrap() {
            Built::Unsupported(reason) => assert!(reason.contains("could not prepare the build"), "{reason}"),
            Built::Done(_) => panic!("built"),
        }
    }
    assert!(matches!(f.try_build(launch(&lib), &[]).unwrap(), Built::Done(_)), "it doesn't need `app`");
    fs::remove_dir_all(&f.cache).unwrap();
    let ignored = ["org.apache.maven.plugins:maven-antrun-plugin:run".to_owned()];
    assert!(matches!(f.try_build(launch(&app), &ignored).unwrap(), Built::Done(_)), "the goal is ignored");
}

/// Only its shaded jar has what a classifier names; the classes folder doesn't.
#[test]
fn leaves_a_launch_to_maven_when_it_needs_another_jar_of_an_uninstalled_module() {
    let resolves = early_plugin("maven-dependency-plugin:3.8.1:properties", "initialize", "");
    let shade = early_plugin(
        "maven-shade-plugin:3.6.0:shade",
        "package",
        "<configuration><shadedArtifactAttached>true</shadedArtifactAttached><shadedClassifierName>all</shadedClassifierName>\
         </configuration>",
    );
    let Some(f) = uninstalled(&shade, &resolves, &[("app/src/main/java/a/A.java", "package a;\npublic class A { }\n")])
    else {
        return;
    };
    let app = fs::read_to_string(f.root.join("app/pom.xml")).unwrap();
    f.write(
        "app/pom.xml",
        &app.replacen("<artifactId>lib</artifactId>", "<artifactId>lib</artifactId><classifier>all</classifier>", 1),
    );
    let target = f.root.join("app");
    let built = f.try_build(Target::Launch { module: &target, test: false, include_provided: false }, &[]).unwrap();
    let output = build_output_tail(&f.events.lock().unwrap());
    assert!(matches!(built, Built::Unsupported(_)) && output.contains("t.uninstalled:lib:jar:all:1"), "{output}");
}

/// An installed module resolves to its jar as before: a goal may need the archive.
#[test]
fn a_prepare_run_keeps_the_installed_jar_of_a_reactor_module() {
    let names = early_plugin(
        "maven-dependency-plugin:3.8.1:build-classpath",
        "initialize",
        "<configuration><outputFile>${project.build.directory}/cp.txt</outputFile></configuration>",
    );
    let files =
        [("lib/src/main/java/l/L.java", "package l;\npublic class L { }\n"), ("app/src/main/java/a/A.java", APP_SRC)];
    let Some(mut f) = uninstalled("", &names, &files) else { return };
    let lib = fs::read_to_string(f.root.join("lib/pom.xml")).unwrap();
    let parent = fs::read_to_string(f.root.join("pom.xml")).unwrap();
    let repo = own_repository(&mut f);
    let user_repo = dirs::home_dir().unwrap().join(".m2/repository");
    f.write("app/src/main/java/a/A.java", "package a;\npublic class A { l.L l; }\n");
    let resolved = |f: &Fixture| {
        assert_eq!(f.launch(false).failure, None);
        fs::read_to_string(f.root.join("app/target/cp.txt")).unwrap()
    };
    assert!(resolved(&f).trim().ends_with("classes"), "not installed");
    let parent = parent.replace("<module>lib</module>", "").replace("<module>app</module>", "");
    if !install_maven_artifact(&f, "root", &parent, &[])
        || !install_maven_artifact(
            &f,
            "lib",
            &lib.replace("<version>1</version>", "<version>1</version><relativePath/>"),
            &[],
        )
    {
        eprintln!("skipped: mvn install failed (offline?)");
        return;
    }
    let pom = fs::read_to_string(f.root.join("pom.xml")).unwrap();
    f.write("pom.xml", &format!("{pom}<!-- prepared again -->\n"));
    assert!(resolved(&f).trim().ends_with("lib-1.jar"), "installed");
    for p in &mut f.model.maven.as_mut().unwrap().projects {
        p.options.push(format!("-Dmaven.repo.local={}", f.root.join(".repo2").display()));
        p.options.push(format!("-Dmaven.repo.local.tail={},{}", repo.display(), user_repo.display()));
    }
    assert!(resolved(&f).trim().ends_with("lib-1.jar"), "installed in a second repository");
}

#[test]
fn a_module_that_only_shades_its_dependencies_is_packaged_for_the_others() {
    let parent = ROOT_POM.replace("</modules>", "<module>shaded</module></modules>");
    let shaded = LIB_POM.replace("<artifactId>lib</artifactId>", "<artifactId>shaded</artifactId>").replace(
        "</project>",
        "<dependencies><dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId>
         <version>1.7.36</version></dependency></dependencies>
         <build><plugins><plugin><groupId>org.apache.maven.plugins</groupId>
         <artifactId>maven-shade-plugin</artifactId><version>3.6.0</version><executions><execution>
         <phase>package</phase><goals><goal>shade</goal></goals></execution></executions><configuration>
         <createDependencyReducedPom>false</createDependencyReducedPom><relocations><relocation>
         <pattern>org.slf4j</pattern><shadedPattern>t.slf4j</shadedPattern></relocation></relocations>
         </configuration></plugin></plugins></build></project>",
    );
    let app = APP_POM.replace(
        "</dependencies>",
        "<dependency><groupId>t</groupId><artifactId>shaded</artifactId><version>1</version></dependency></dependencies>",
    );
    let Some(f) = Fixture::new(&[
        ("pom.xml", &parent),
        ("shaded/pom.xml", &shaded),
        ("lib/src/main/java/Lib.java", "public class Lib {}"),
        ("app/pom.xml", &app),
        ("app/src/main/java/App.java", "class App { Lib lib; t.slf4j.Logger log; }"),
        ("app/src/test/java/AppTest.java", "class AppTest { App app; }"),
    ]) else {
        return;
    };
    let module = f.root.join("app");
    let Ok(Built::Unsupported(reason)) = f.try_build(Target::Module(&module), &[]) else { panic!() };
    assert!(reason.contains("maven-shade-plugin"), "{reason}");
    let cancel = CancellationToken::new();
    for test in [false, true] {
        let built =
            crate::compile::build_for_launch(&f.root, &f.model, &module, test, BuildKind::Rebuild, &cancel, &|_| {})
                .unwrap();
        assert_eq!(built.failure, None);
    }
    assert!(module.join("target/classes/App.class").is_file());
    // The other modules stop at their classes.
    assert!(!module.join("target/app-1.jar").exists());
    assert!(!f.root.join("lib/target/lib-1.jar").exists());
    let cp =
        crate::compile::module_classpath(&f.root, &f.model, &module, false, false, None, &f.cache, &cancel).unwrap();
    assert!(std::env::split_paths(&cp).any(|p| p.ends_with("shaded/target/shaded-1.jar")), "{cp}");
}

#[test]
fn a_real_maven_compile_goal_can_be_skipped_with_a_cached_reactor() {
    let pom = APP_POM.replace(
        "</build>",
        concat!(
            "<plugins><plugin><groupId>org.apache.maven.plugins</groupId>",
            "<artifactId>maven-jar-plugin</artifactId><version>3.4.1</version>",
            "<executions><execution><id>early-jar</id><phase>compile</phase>",
            "<goals><goal>jar</goal></goals></execution></executions></plugin></plugins></build>",
        ),
    );
    let Some(f) = Fixture::new(&[
        ("app/pom.xml", &pom),
        ("lib/src/main/java/l/L.java", "package l; public class L {}"),
        ("app/src/main/java/a/A.java", "package a; public class A { l.L dependency; }"),
    ]) else {
        return;
    };
    let module = f.root.join("app");
    let go = |ignored: &[String]| {
        f.try_build(Target::Launch { module: &module, test: false, include_provided: false }, ignored).unwrap()
    };
    let goal = "org.apache.maven.plugins:maven-jar-plugin:jar";
    assert!(matches!(go(&[]), Built::Unsupported(reason) if reason.contains(goal)));
    f.steps();
    let Built::Done(output) = go(&[goal.into()]) else { panic!("expected the configured build to use javac") };
    assert!(output.failure.is_none(), "{:?}", output.messages);
    assert!(f.out("t.app/classes/a/A.class").is_file());
    assert!(!f.root.join("app/target/app-1.jar").exists());
    assert!(f.steps().iter().all(|step| step.starts_with("javac")), "the prepared model was reused");
    assert!(matches!(go(&[]), Built::Unsupported(reason) if reason.contains(goal)));
}

#[test]
fn builds_a_maven_reactor_with_inherited_javac_launcher_options() {
    let pom = ROOT_POM.replace(
        "<parameters>true</parameters>",
        "<compilerArgs><arg>-Xlint:unchecked</arg><arg>-Xlint:deprecation</arg>\
         <arg>-J-Duser.language=en_us</arg><arg>-parameters</arg></compilerArgs>",
    );
    let Some(f) = Fixture::new(&[
        ("pom.xml", &pom),
        ("lib/src/main/java/l/L.java", "package l; public class L {}"),
        ("app/src/main/java/a/A.java", "package a; public class A { public void compile(l.L dependency) {} }"),
    ]) else {
        return;
    };

    let build = f.build(Target::Project);
    assert_eq!(build.failure, None, "{:?}", build.messages);
    assert!(f.out("t.lib/classes/l/L.class").is_file());
    let class = fs::read(f.out("t.app/classes/a/A.class")).unwrap();
    let attribute = b"MethodParameters";
    assert!(class.windows(attribute.len()).any(|bytes| bytes == attribute), "javac should keep -parameters");
}

#[test]
fn maven_resource_goals_work_without_plugin_metadata_at_the_reactor_root() {
    // #10825: only the child binds the resources plugin. A mirror can have all the
    // artifacts and still lack both prefix and version metadata for the aggregator.
    let root = r#"<project><modelVersion>4.0.0</modelVersion>
        <groupId>t</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging>
        <modules><module>app</module></modules></project>"#;
    let app = r#"<project><modelVersion>4.0.0</modelVersion>
        <parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent>
        <artifactId>app</artifactId>
        <properties><maven.compiler.release>11</maven.compiler.release></properties>
        <build><plugins>
          <plugin><artifactId>maven-resources-plugin</artifactId><version>3.4.0</version></plugin>
          <plugin><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin>
        </plugins></build></project>"#;
    let Some(f) = Fixture::new(&[
        ("pom.xml", root),
        ("app/pom.xml", app),
        ("app/src/main/java/a/A.java", "package a; public class A {}"),
        ("app/src/main/resources/main.txt", "one"),
        ("app/src/test/resources/test.txt", "one"),
    ]) else {
        return;
    };
    let build = f.launch(true);
    assert_eq!(build.failure, None, "{:?}", build.messages);
    let steps = f.steps();
    assert!(steps[0].contains("org.apache.maven.plugins:maven-resources-plugin:testResources"), "{steps:?}");
    assert!(f.out("t.app/classes/a/A.class").is_file());
    assert_eq!(fs::read_to_string(f.out("t.app/classes/main.txt")).unwrap(), "one");
    assert_eq!(fs::read_to_string(f.out("t.app/test-classes/test.txt")).unwrap(), "one");

    f.write("app/src/main/resources/main.txt", "two");
    f.write("app/src/test/resources/test.txt", "two");
    assert_eq!(f.launch(true).failure, None);
    let steps = f.steps();
    assert_eq!(steps.len(), 1, "{steps:?}");
    assert!(steps[0].contains("org.apache.maven.plugins:maven-resources-plugin:resources"), "{steps:?}");
    assert!(steps[0].contains("org.apache.maven.plugins:maven-resources-plugin:testResources"), "{steps:?}");
    assert_eq!(fs::read_to_string(f.out("t.app/classes/main.txt")).unwrap(), "two");
    assert_eq!(fs::read_to_string(f.out("t.app/test-classes/test.txt")).unwrap(), "two");
    assert_eq!(f.launch(true).failure, None);
    assert!(f.steps().is_empty());
}

#[test]
fn refreshes_maven_resources_without_a_newer_timestamp() {
    // #7340: before 3.4.0 the plugin compares timestamps. Maven uses the plugin's
    // configuration in lib and the default-cli execution's configuration in app.
    let root = ROOT_POM.replace("3.4.0", "3.3.1");
    let app = APP_POM.replace(
        "</build>",
        "<plugins><plugin><artifactId>maven-resources-plugin</artifactId><executions>\
         <execution><id>default-cli</id><configuration><encoding>UTF-8</encoding></configuration></execution>\
         </executions></plugin></plugins></build>",
    );
    let main = "lib/src/main/resources/mapper.xml";
    let test = "app/src/test/resources/test.txt";
    let Some(f) = Fixture::new(&[("pom.xml", &root), ("app/pom.xml", &app), (main, "old"), (test, "old")]) else {
        return;
    };
    assert_eq!(f.launch(true).failure, None);
    let copies = [f.out("t.lib/classes/mapper.xml"), f.out("t.app/test-classes/test.txt")];
    for (source, copy) in [main, test].into_iter().zip(&copies) {
        assert_eq!(fs::read_to_string(copy).unwrap(), "old");
        let path = f.root.join(source);
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        f.write(source, "updated");
        fs::File::options().write(true).open(path).unwrap().set_modified(modified).unwrap();
    }
    assert_eq!(f.launch(true).failure, None);
    for copy in copies {
        assert_eq!(fs::read_to_string(copy).unwrap(), "updated");
    }
}

#[test]
fn builds_maven_modules_with_javac_and_only_what_changed() {
    let Some(f) = Fixture::new(&[
        (
            "lib/src/main/java/l/L.java",
            "package l;\npublic class L { public static String name() { return \"lib\"; } }\n",
        ),
        (
            "app/src/main/java/a/A.java",
            "package a;\npublic class A { public static void main(String[] args) { System.out.println(l.L.name()); } }\n",
        ),
        ("app/src/main/resources/app.properties", "version=${project.version}\n"),
        ("app/src/test/java/a/ATest.java", "package a;\npublic class ATest { String s = l.L.name(); }\n"),
    ]) else {
        return;
    };

    // First build: Maven prepares the model, javac compiles lib then app into their outputs.
    let first = f.launch(false);
    assert_eq!(first.failure, None, "{:?}", first.messages);
    assert_eq!(first.class_paths[0], f.out("t.app/classes"));
    assert!(first.class_paths.contains(&f.out("t.lib/classes")), "{:?}", first.class_paths);
    assert!(f.out("t.app/classes/a/A.class").is_file());
    assert!(f.out("t.lib/classes/l/L.class").is_file());
    assert!(!model::output_root(&f.cache, f.key).exists());
    assert_eq!(fs::read_to_string(f.out("t.app/classes/app.properties")).unwrap(), "version=1\n");
    let steps = f.steps();
    assert!(steps[0].contains("process-resources"), "{steps:?}");
    assert_eq!(steps[1..], ["javac lib (main, 1 file)", "javac app (main, 1 file)"]);

    // Nothing changed: no Maven, no javac.
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());

    // A change inside a method compiles that class only, without Maven.
    f.write(
        "lib/src/main/java/l/L.java",
        "package l;\npublic class L { public static String name() { return \"lib 2\"; } }\n",
    );
    assert_eq!(f.steps_of_launch(), ["javac lib (main, 1 file)"]);

    // A resource change is processed by Maven (it filters), and compiles nothing.
    f.write("app/src/main/resources/app.properties", "version=${project.version}\nmore=1\n");
    let steps = f.steps_of_launch();
    assert_eq!(steps.len(), 1, "{steps:?}");
    assert!(steps[0].contains(MAVEN_RESOURCES) && steps[0].contains("-pl t:app"), "{steps:?}");
    // #7340: content replaced without a newer mtime is copied too.
    assert!(steps[0].contains("-Dmaven.resources.overwrite=true"), "{steps:?}");
    assert_eq!(fs::read_to_string(f.out("t.app/classes/app.properties")).unwrap(), "version=1\nmore=1\n");

    // A deleted source leaves no class behind.
    f.write("app/src/main/java/a/Gone.java", "package a;\nclass Gone {}\n");
    assert_eq!(f.steps_of_launch(), ["javac app (main, 1 of 2 files)"]);
    assert!(f.out("t.app/classes/a/Gone.class").is_file());
    fs::remove_file(f.root.join("app/src/main/java/a/Gone.java")).unwrap();
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());
    assert!(!f.out("t.app/classes/a/Gone.class").exists());

    // Compile errors fail the build with positioned messages.
    f.write("app/src/main/java/a/A.java", "package a;\npublic class A { int x = \"s\"; }\n");
    let failed = f.launch(false);
    let failure = failed.failure.expect("fails");
    assert!(failure.contains("incompatible types"), "{failure}");
    let error = failed.messages.iter().find(|m| m.severity == Severity::Error).unwrap();
    assert_eq!(error.path.as_deref(), Some(f.root.join("app/src/main/java/a/A.java").as_path()));
    assert_eq!(error.range.unwrap().start, Pos::new(1, 25));
    // It compiles again next time, even unchanged.
    f.steps();
    assert!(f.launch(false).failure.is_some());
    assert_eq!(f.steps(), ["javac app (main, 1 file)"]);

    // A test launch compiles the module's tests after its main classes.
    f.write(
        "app/src/main/java/a/A.java",
        "package a;\npublic class A { public static void main(String[] args) { System.out.println(l.L.name()); } }\n",
    );
    let tests = f.launch(true);
    assert_eq!(tests.failure, None, "{:?}", tests.messages);
    assert_eq!(tests.class_paths[..2], [f.out("t.app/test-classes"), f.out("t.app/classes")]);
    assert!(f.out("t.app/test-classes/a/ATest.class").is_file());

    // Recompile compiles the file even unchanged.
    f.steps();
    let file = f.root.join("app/src/main/java/a/A.java");
    assert_eq!(f.build(Target::File(&file)).failure, None);
    assert_eq!(f.steps(), ["javac app (main, 1 file)"]);
    // Build Project builds every module's main and test classes.
    f.write("lib/src/test/java/l/LTest.java", "package l;\nclass LTest { String s = L.name(); }\n");
    assert_eq!(f.build(Target::Project).failure, None);
    assert_eq!(f.steps(), ["javac lib (tests, 1 file)"]);
    assert!(f.out("t.lib/test-classes/l/LTest.class").is_file());

    // Build Module on the root aggregator compiles every submodule under it.
    f.write("app/src/test/java/a/AggTest.java", "package a;\nclass AggTest { String s = l.L.name(); }\n");
    assert_eq!(f.build(Target::Module(&f.root)).failure, None);
    assert_eq!(f.steps(), ["javac app (tests, 1 of 2 files)"]);
    assert!(f.out("t.app/test-classes/a/AggTest.class").is_file());
}

/// #7743: a dependency's own dependencies come before its next sibling on the classpath, as in
/// `mvn compile`, so of two artifacts with the same classes (`dom4j:dom4j` 1.x and
/// `org.dom4j:dom4j` 2.x) javac sees the one Maven does.
#[test]
fn maven_classpath_lists_dependencies_in_maven_order() {
    let module = |name: &str, deps: &[&str]| {
        let deps: String = deps
            .iter()
            .map(|d| {
                format!("<dependency><groupId>t</groupId><artifactId>{d}</artifactId><version>1</version></dependency>")
            })
            .collect();
        format!(
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>root</artifactId>\
             <version>1</version></parent><artifactId>{name}</artifactId><dependencies>{deps}</dependencies></project>"
        )
    };
    let root = ROOT_POM.replace(
        "<module>lib</module>",
        "<module>newdom</module><module>olddom</module><module>x</module><module>lib</module>",
    );
    let (newdom, olddom, x, lib) =
        (module("newdom", &[]), module("olddom", &[]), module("x", &["newdom"]), module("lib", &["x", "olddom"]));
    let Some(f) = Fixture::new(&[
        ("pom.xml", &root),
        ("newdom/pom.xml", &newdom),
        ("olddom/pom.xml", &olddom),
        ("x/pom.xml", &x),
        ("lib/pom.xml", &lib),
        ("newdom/src/main/java/d/Element.java", "package d;\npublic class Element { public void fresh() {} }\n"),
        ("olddom/src/main/java/d/Element.java", "package d;\npublic class Element {}\n"),
        ("app/src/main/java/a/A.java", "package a;\nclass A { void f() { new d.Element().fresh(); } }\n"),
    ]) else {
        return;
    };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    let position = |name: &str| built.class_paths.iter().position(|p| *p == f.out(&format!("t.{name}/classes")));
    assert!(position("newdom") < position("olddom"), "{:?}", built.class_paths);
}

#[test]
fn spring_boot_includes_provided_dependencies_in_maven_order() {
    let paths = |names: &[&str]| names.iter().map(PathBuf::from).collect::<Vec<_>>();
    let mut project = ProjectModel {
        main: SourceSet {
            output: "classes".into(),
            classpath: paths(&["compile", "provided", "system"]),
            runtime_classpath: paths(&["compile", "runtime", "system"]),
            ..Default::default()
        },
        test: SourceSet {
            output: "test-classes".into(),
            runtime_classpath: paths(&["classes", "compile", "provided", "test", "runtime", "system"]),
            ..Default::default()
        },
        ..Default::default()
    };
    let runtime = paths(&["classes", "compile", "runtime", "system"]);
    assert_eq!(class_paths(&project, false, false), runtime);
    assert_eq!(class_paths(&project, false, true), paths(&["classes", "compile", "provided", "runtime", "system"]));
    assert_eq!(
        class_paths(&project, true, true),
        paths(&["test-classes", "classes", "compile", "provided", "test", "runtime", "system"])
    );
    project.gradle_path = Some(":app".into());
    assert_eq!(class_paths(&project, false, true), runtime);
}

#[test]
fn spring_boot_can_run_with_a_provided_reactor_module() {
    let pom = APP_POM.replace("</dependency>", "<scope>provided</scope></dependency>");
    let Some(f) = Fixture::new(&[
        ("app/pom.xml", &pom),
        ("lib/src/main/java/l/L.java", "package l; public class L {}"),
        ("app/src/main/java/a/A.java", "package a; public class A { l.L provided; }"),
    ]) else {
        return;
    };
    let module = f.root.join("app");
    let lib = f.out("t.lib/classes");
    let boot = f.build(Target::Launch { module: &module, test: false, include_provided: true });
    assert_eq!(boot.failure, None, "{:?}", boot.messages);
    assert!(boot.class_paths.contains(&lib));
    assert_eq!(f.java_build(&[]).recorded_launch(&module, false, true), Some(boot.class_paths));
    assert!(!f.launch(false).class_paths.contains(&lib));
    let sets = f.java_build(&[]).recorded_source_sets(&module, true).unwrap();
    assert_eq!(sets.len(), 2);
    assert!(sets[0].classpath.contains(&lib));
    assert_eq!(java_sources(&sets[0], &CancellationToken::new()).unwrap(), [module.join("src/main/java/a/A.java")]);
    assert!(f.launch(true).class_paths.contains(&lib));
}

#[test]
fn maps_resources_to_the_output_paths_the_build_tool_writes() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    write(&root, "src/main/resources/app.properties", "a=1");
    write(&root, "src/main/resources/notes.txt", "n");
    write(&root, "src/main/resources/deep/app.properties", "b=2");
    let resources = root.join("src/main/resources");
    let output = root.join("out/classes");
    let set = SourceSet {
        output: output.clone(),
        resources: vec![
            ResourceRoot { directory: resources.clone(), ..Default::default() },
            ResourceRoot {
                directory: resources.clone(),
                target_path: Some(root.join("target/classes").to_string_lossy().into_owned()),
                ..Default::default()
            },
            ResourceRoot {
                directory: resources.clone(),
                target_path: Some("../external".into()),
                ..Default::default()
            },
            // A `<targetPath>` and an `<includes>` pattern, as a POM can configure them.
            ResourceRoot {
                directory: resources,
                target_path: Some("META-INF".into()),
                includes: vec!["*.properties".into()],
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    assert_eq!(
        resource_outputs(&set, &CancellationToken::new()).unwrap(),
        BTreeSet::from([
            output.join("app.properties"),
            output.join("notes.txt"),
            output.join("deep/app.properties"),
            output.join("META-INF/app.properties"),
        ])
    );
}

#[test]
fn follows_interpolated_resource_targets_in_a_resource_only_maven_module() {
    let lib = LIB_POM.replace(
        "</project>",
        r#"<build>
          <resources>
            <resource>
              <directory>src/main/resources</directory>
              <targetPath>${project.build.outputDirectory}</targetPath>
            </resource>
            <resource>
              <directory>src/export</directory>
              <targetPath>${project.build.directory}/export</targetPath>
            </resource>
          </resources>
          <testResources><testResource>
            <directory>src/test/resources</directory>
            <targetPath>${project.build.testOutputDirectory}/config</targetPath>
          </testResource></testResources>
        </build></project>"#,
    );
    let Some(f) = Fixture::new(&[
        ("lib/pom.xml", &lib),
        ("lib/src/main/resources/jdbc.properties", "port=1"),
        ("lib/src/test/resources/test.properties", "test=true"),
        ("lib/src/export/data.txt", "external"),
        ("app/src/main/java/a/A.java", "package a; public class A {}"),
    ]) else {
        return;
    };
    let first = f.launch(false);
    assert_eq!(first.failure, None, "{:?}", first.messages);
    assert!(first.class_paths.contains(&f.out("t.lib/classes")));
    let jdbc = f.out("t.lib/classes/jdbc.properties");
    assert_eq!(fs::read_to_string(&jdbc).unwrap(), "port=1");
    assert!(f.out("t.lib/test-classes/config/test.properties").is_file());
    assert!(f.root.join("lib/target/export/data.txt").is_file());

    f.write("lib/src/main/resources/jdbc.properties", "port=22");
    let steps = f.steps_of_launch();
    assert!(steps.iter().any(|s| s.contains("-pl t:lib") && s.contains(MAVEN_RESOURCES)), "{steps:?}");
    assert_eq!(fs::read_to_string(&jdbc).unwrap(), "port=22");
    let state = state_path_of(&model::reactor_dir(&f.cache, f.key), "t:lib", false, "resource-outputs");
    let recorded: ResourceOutputs = serde_json::from_slice(&fs::read(state).unwrap()).unwrap();
    assert_eq!(recorded, BTreeMap::from([(jdbc.clone(), file_stamp(&jdbc))]));
    assert!(f.steps_of_launch().is_empty());
}

#[test]
fn repairs_resource_records_outside_the_output_without_deleting_the_files() {
    let Some(f) = Fixture::new(&[
        ("lib/src/main/resources/jdbc.properties", "port=1"),
        ("app/src/main/java/a/A.java", "package a; public class A {}"),
    ]) else {
        return;
    };
    assert_eq!(f.launch(false).failure, None);
    let jdbc = f.out("t.lib/classes/jdbc.properties");
    fs::remove_file(&jdbc).unwrap();
    f.write("elsewhere/jdbc.properties", "another build");
    let external = f.root.join("elsewhere/jdbc.properties");
    let state = state_path_of(&model::reactor_dir(&f.cache, f.key), "t:lib", false, "resource-outputs");
    model::write_json(&state, &[&external]).unwrap();

    assert!(f.steps_of_launch().iter().any(|s| s.contains(MAVEN_RESOURCES)));
    assert_eq!(fs::read_to_string(external).unwrap(), "another build");
    assert_eq!(fs::read_to_string(jdbc).unwrap(), "port=1");
    assert!(f.steps_of_launch().is_empty());
}

const PRINTS_LIB: &str =
    "package a;\npublic class A { public static void main(String[] args) { System.out.println(l.L.name()); } }\n";

fn lib_named(name: &str) -> String {
    format!("package l;\npublic class L {{ public static String name() {{ return \"{name}\"; }} }}\n")
}

#[test]
fn a_launch_repairs_what_a_terminal_build_did_to_the_output() {
    let Some(f) = Fixture::new(&[
        ("lib/src/main/java/l/L.java", &lib_named("one")),
        ("app/src/main/java/a/A.java", PRINTS_LIB),
        ("app/src/main/java/a/Other.java", "package a;\nclass Other {}\n"),
        ("app/src/main/resources/app.properties", "version=${project.version}\n"),
    ]) else {
        return;
    };
    let (_, mvn) = tools().unwrap();
    let mvn = |args: &[&str]| {
        let args = ["-q", "-B"].iter().chain(args);
        let status = std::process::Command::new(&mvn).args(args).current_dir(&f.root).status().unwrap();
        assert!(status.success());
    };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    let run = || run_app(&built.class_paths);
    assert_eq!(run(), "one");

    // `mvn clean` leaves nothing: everything is compiled and copied again.
    mvn(&["clean"]);
    let steps = f.steps_of_launch();
    assert!(steps.iter().any(|s| s == "javac app (main, 2 files)"), "{steps:?}");
    assert_eq!(run(), "one");
    assert_eq!(fs::read_to_string(f.out("t.app/classes/app.properties")).unwrap(), "version=1\n");
    assert!(f.steps_of_launch().is_empty());

    // A terminal build of the same sources writes the same classes: nothing to do.
    mvn(&["clean", "compile"]);
    let steps = f.steps_of_launch();
    assert!(!steps.iter().any(|s| s.starts_with("javac")), "{steps:?}");
    assert!(f.steps_of_launch().is_empty());

    // Classes of other sources: the ones that differ are compiled again, the unknown ones go.
    f.write("lib/src/main/java/l/L.java", &lib_named("two"));
    f.write("lib/src/main/java/l/Added.java", "package l;\npublic class Added {}\n");
    mvn(&["compile"]);
    assert_eq!(run(), "two");
    fs::remove_file(f.root.join("lib/src/main/java/l/Added.java")).unwrap();
    f.write("lib/src/main/java/l/L.java", &lib_named("three"));
    assert_eq!(f.steps_of_launch(), ["javac lib (main, 1 file)"]);
    assert_eq!(run(), "three");
    assert!(!f.out("t.lib/classes/l/Added.class").exists());

    // One class replaced and a resource filtered by another build, with the sources unchanged.
    fs::copy(f.out("t.app/classes/a/Other.class"), f.out("t.app/classes/a/A.class")).unwrap();
    f.write("app/target/classes/app.properties", "version=another\n");
    let steps = f.steps_of_launch();
    assert!(steps[0].contains(MAVEN_RESOURCES), "{steps:?}");
    assert_eq!(steps[1..], ["javac app (main, 1 of 2 files)"]);
    assert_eq!(run(), "three");
    assert_eq!(fs::read_to_string(f.out("t.app/classes/app.properties")).unwrap(), "version=1\n");
    assert!(f.steps_of_launch().is_empty());
}

#[test]
fn a_class_among_the_resources_stays_in_the_output() {
    let Some(f) = Fixture::new(&[
        ("app/src/main/java/a/A.java", "package a;\npublic class A {}\n"),
        ("app/src/main/resources/templates/T.class", "bytes"),
    ]) else {
        return;
    };
    f.steps_of_launch();
    let copy = f.out("t.app/classes/templates/T.class");
    assert!(copy.is_file());
    assert!(f.steps_of_launch().is_empty());
    assert!(copy.is_file());
}

#[test]
fn a_class_another_plugin_put_into_the_output_stays_there() {
    let Some(f) =
        Fixture::new(&[("lib/src/main/java/l/L.java", &lib_named("one")), ("app/src/main/java/a/A.java", PRINTS_LIB)])
    else {
        return;
    };
    f.steps_of_launch();
    // As `dependency:unpack` does: no source of the module compiles to it.
    let unpacked = f.out("t.app/classes/l/L.class");
    fs::create_dir_all(unpacked.parent().unwrap()).unwrap();
    fs::copy(f.out("t.lib/classes/l/L.class"), &unpacked).unwrap();
    assert!(f.steps_of_launch().is_empty());
    assert!(unpacked.is_file());

    let on_event = |_: BuildEvent| {};
    let app = f.root.join("app");
    let target = Target::Launch { module: &app, test: false, include_provided: false };
    let rebuilt = f.java_build(&[]).build(target, BuildKind::Rebuild, &CancellationToken::new(), &on_event).unwrap();
    assert!(matches!(rebuilt, Built::Done(outputs) if outputs.failure.is_none()));
    assert!(unpacked.is_file());
    assert!(f.out("t.app/classes/a/A.class").is_file());
}

#[test]
fn projects_that_share_an_output_folder_keep_folders_of_their_own_in_the_cache() {
    let shared = |pom: &str| {
        let build = "<build><outputDirectory>${project.basedir}/../classes</outputDirectory>";
        if pom.contains("<build>") {
            pom.replace("<build>", build)
        } else {
            pom.replace("</project>", &format!("{build}</build></project>"))
        }
    };
    let Some(f) = Fixture::new(&[
        ("lib/pom.xml", &shared(LIB_POM)),
        ("app/pom.xml", &shared(APP_POM)),
        ("lib/src/main/java/l/L.java", &lib_named("one")),
        ("app/src/main/java/a/A.java", PRINTS_LIB),
        ("app/src/main/resources/app.properties", "a=1\n"),
    ]) else {
        return;
    };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    let out = model::output_root(&f.cache, f.key);
    assert_eq!(built.class_paths[..2], [out.join("t.app/classes"), out.join("t.lib/classes")]);
    assert_eq!(run_app(&built.class_paths), "one");
    assert!(!f.root.join("classes").exists());
    // The resources step runs for one project alone and must write to the same place.
    f.write("app/src/main/resources/app.properties", "a=22\n");
    f.steps_of_launch();
    assert_eq!(fs::read_to_string(out.join("t.app/classes/app.properties")).unwrap(), "a=22\n");
    assert!(!f.root.join("classes").exists());
    assert!(f.steps_of_launch().is_empty());
}

#[test]
fn a_project_the_language_server_compiles_in_place_moves_to_the_cache_and_back() {
    let Some(f) = Fixture::new(&[
        ("lib/src/main/java/l/L.java", &lib_named("one")),
        ("app/src/main/java/a/A.java", PRINTS_LIB),
        ("lib/.project", "<projectDescription/>"),
    ]) else {
        return;
    };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    let cached = model::output_root(&f.cache, f.key).join("t.lib/classes");
    assert_eq!(built.class_paths[..2], [f.out("t.app/classes"), cached.clone()]);
    assert_eq!(run_app(&built.class_paths), "one");

    fs::remove_file(f.root.join("lib/.project")).unwrap();
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert_eq!(built.class_paths[..2], [f.out("t.app/classes"), f.out("t.lib/classes")]);
    assert_eq!(run_app(&built.class_paths), "one");
    assert!(!cached.exists(), "the output nothing uses any more is removed");
}

#[test]
fn deletes_the_output_of_a_resource_removed_from_the_sources() {
    let Some(f) = Fixture::new(&[
        ("app/src/main/java/a/A.java", "package a;\npublic class A {}\n"),
        ("app/src/main/resources/app.properties", "version=${project.version}\n"),
        ("app/src/main/resources/META-INF/spring.factories", "a.A\n"),
    ]) else {
        return;
    };
    assert_eq!(f.launch(false).failure, None);
    assert_eq!(fs::read_to_string(f.out("t.app/classes/META-INF/spring.factories")).unwrap(), "a.A\n");
    assert!(f.steps_of_launch().is_empty());

    // A deleted resource leaves no copy behind: the launch would read a file the sources no longer have.
    fs::remove_file(f.root.join("app/src/main/resources/META-INF/spring.factories")).unwrap();
    let steps = f.steps_of_launch();
    assert!(steps.iter().any(|s| s.contains(MAVEN_RESOURCES)), "{steps:?}");
    assert!(!f.out("t.app/classes/META-INF/spring.factories").exists(), "the removed resource stays on the classpath");
    // The resource that is still there keeps its copy, and a launch with nothing changed runs nothing.
    assert_eq!(fs::read_to_string(f.out("t.app/classes/app.properties")).unwrap(), "version=1\n");
    assert!(f.steps_of_launch().is_empty());
}

#[test]
fn recompiles_the_classes_an_api_change_reaches() {
    let Some(f) = Fixture::new(&[
        ("lib/src/main/java/l/Base.java", "package l;\npublic class Base { public int m() { return 1; } }\n"),
        ("lib/src/main/java/l/Sub.java", "package l;\npublic class Sub extends Base {}\n"),
        ("lib/src/main/java/l/User.java", "package l;\nclass User { int u(Sub s) { return s.m(); } }\n"),
        ("lib/src/main/java/l/Const.java", "package l;\npublic class Const { public static final int X = 1; }\n"),
        ("lib/src/main/java/l/ConstUser.java", "package l;\nclass ConstUser { int c() { return Const.X; } }\n"),
        ("lib/src/main/java/l/Other.java", "package l;\npublic class Other { public int o() { return 1; } }\n"),
        ("app/src/main/java/a/A.java", "package a;\nclass A { int a() { return new l.Other().o(); } }\n"),
        ("app/src/main/java/a/B.java", "package a;\nclass B { static final int Y = l.Const.X; }\n"),
        ("app/src/main/java/a/C.java", "package a;\nclass C { int c() { return B.Y; } }\n"),
    ]) else {
        return;
    };
    assert_eq!(f.steps_of_launch()[1..], ["javac lib (main, 6 files)", "javac app (main, 3 files)"]);

    // A body change: that class only, and nothing downstream.
    f.write("lib/src/main/java/l/Other.java", "package l;\npublic class Other { public int o() { return 2; } }\n");
    assert_eq!(f.steps_of_launch(), ["javac lib (main, 1 of 6 files)"]);

    // An API change reaches the classes that use the class or a subclass of it.
    f.write(
        "lib/src/main/java/l/Base.java",
        "package l;\npublic class Base { public int m() { return 1; } public int n() { return 2; } }\n",
    );
    assert_eq!(f.steps_of_launch(), ["javac lib (main, 1 of 6 files)", "javac lib (main, 2 of 6 files)"]);

    // Across modules: only the classes that use it.
    f.write(
        "lib/src/main/java/l/Other.java",
        "package l;\npublic class Other { public int o() { return 2; } public void p() {} }\n",
    );
    assert_eq!(f.steps_of_launch(), ["javac lib (main, 1 of 6 files)", "javac app (main, 1 of 3 files)"]);

    // A compile-time constant is copied into its uses, and the constants made of it into theirs.
    f.write("lib/src/main/java/l/Const.java", "package l;\npublic class Const { public static final int X = 2; }\n");
    assert_eq!(
        f.steps_of_launch(),
        [
            "javac lib (main, 1 of 6 files)",
            "javac lib (main, 1 of 6 files)",
            "javac app (main, 1 of 3 files)",
            "javac app (main, 1 of 3 files)"
        ]
    );
    // A removed one fails a class that has only its value.
    f.write("lib/src/main/java/l/Const.java", "package l;\npublic class Const {}\n");
    assert!(f.launch(false).failure.expect("fails").contains("ConstUser.java"));
    f.write("lib/src/main/java/l/Const.java", "package l;\npublic class Const { public static final int X = 2; }\n");
    assert_eq!(f.launch(false).failure, None);

    // A removed method fails the classes that still call it.
    f.write("lib/src/main/java/l/Base.java", "package l;\npublic class Base { public int n() { return 2; } }\n");
    let failed = f.launch(false);
    assert!(failed.failure.expect("fails").contains("User.java"));
}

const PICK_LONG: &str = "package l;\npublic class X { public static int f(long v) { return 1; } }\n";

fn main_class(imports: &str, call: &str) -> String {
    format!(
        "package a;\n{imports}\nclass A {{ public static void main(String[] s) {{ System.out.println({call}); }} }}\n"
    )
}

/// `app` compiled after `file` changes to `after` runs as if compiled from scratch: 1, then 2.
fn follows_the_change(files: &[(&str, &str)], file: &str, after: &str) {
    let Some(f) = Fixture::new(files) else { return };
    f.steps_of_launch();
    assert_eq!(run_app(&f.launch(false).class_paths), "1");
    f.write(file, after);
    f.steps_of_launch();
    assert_eq!(run_app(&f.launch(false).class_paths), "2");
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());
}

#[test]
fn an_overload_added_to_a_statically_imported_class_reaches_the_importer() {
    // A's class refers to X only: nothing in it says that Y was searched for `f` too.
    let y = |f: &str| format!("package l;\npublic class Y {{ public static int g() {{ return 0; }}{f} }}\n");
    let (unrelated, better) = (y(""), y(" public static int f(int v) { return 2; }"));
    let on_demand = main_class("import static l.X.*;\nimport static l.Y.*;", "f(1)");
    for dir in ["lib", "app"] {
        let (x_file, y_file) = (format!("{dir}/src/main/java/l/X.java"), format!("{dir}/src/main/java/l/Y.java"));
        follows_the_change(
            &[(&x_file, PICK_LONG), (&y_file, &unrelated), ("app/src/main/java/a/A.java", &on_demand)],
            &y_file,
            &better,
        );
    }
    // Named imports, of a member Y inherits.
    follows_the_change(
        &[
            ("lib/src/main/java/l/X.java", PICK_LONG),
            ("lib/src/main/java/l/Base.java", "package l;\npublic class Base {}\n"),
            (
                "lib/src/main/java/l/Y.java",
                "package l;\npublic class Y extends Base { public static int f(String v) { return 0; } }\n",
            ),
            ("app/src/main/java/a/A.java", &main_class("import static l.X.f;\nimport static l.Y.f;", "f(1)")),
        ],
        "lib/src/main/java/l/Base.java",
        "package l;\npublic class Base { public static int f(int v) { return 2; } }\n",
    );
}

#[test]
fn a_new_class_of_another_module_takes_over_a_simple_name() {
    let t = |package: &str, v: u32| {
        format!("package {package};\npublic class T {{ public static int v() {{ return {v}; }} }}\n")
    };
    follows_the_change(
        &[
            ("lib/src/main/java/l/T.java", &t("l", 1)),
            ("app/src/main/java/a/A.java", &main_class("import l.*;", "T.v()")),
        ],
        "lib/src/main/java/a/T.java",
        &t("a", 2),
    );
}

#[test]
fn an_import_can_name_a_nested_class() {
    let refs = |name| incremental::import_refs(name).collect::<Vec<_>>();
    assert_eq!(refs("a.B.C"), ["a/B/C", "a/B$C", "a$B$C"]);
    assert!(refs("java.util.List").is_empty());
}

#[test]
fn splits_the_class_path_off_the_options() {
    let split =
        |options: &[&str]| incremental::split_class_path(&options.iter().map(|o| (*o).to_owned()).collect::<Vec<_>>());
    assert_eq!(
        split(&["-d", "out", "-classpath", "a:b", "-g"]),
        Some((["-d", "out", "-g"].map(String::from).into(), "a:b".into()))
    );
    assert_eq!(split(&["-classpath", "a", "-cp", "b"]), None);
    assert_eq!(split(&["-classpath", "a", "--module-path=b"]), None);
    assert_eq!(split(&["-g"]), None);
}

/// One source set compiled against jars built by the test.
struct LibraryFixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    home: PathBuf,
    service: JavaBuildService,
}

impl LibraryFixture {
    fn new() -> Option<Self> {
        let (home, _) = tools()?;
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        Some(Self { _tmp: tmp, root, home, service: JavaBuildService::default() })
    }

    fn run(&self, tool: &str, args: &[&str]) {
        let out = std::process::Command::new(self.home.join("bin").join(tool))
            .args(args)
            .current_dir(&self.root)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// Builds `name` from the sources and other files of `files`.
    fn jar(&self, name: &str, files: &[(&str, &str)]) -> PathBuf {
        let dir = self.root.join("work");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("classes")).unwrap();
        for (rel, text) in files {
            let to = if rel.ends_with(".java") { "work/src" } else { "work/classes" };
            write(&self.root, &format!("{to}/{rel}"), text);
            if rel.ends_with(".java") {
                self.run("javac", &["-proc:none", "-d", "work/classes", "-cp", "work/classes", &format!("{to}/{rel}")]);
            }
        }
        self.run("jar", &["cf", name, "-C", "work/classes", "."]);
        self.root.join(name)
    }

    /// Compiles `src` against `libraries` and returns how many files it compiled.
    fn compile(&self, libraries: &[&PathBuf], extra: &[&str]) -> usize {
        let output = self.root.join("out");
        let class_path = std::env::join_paths(std::iter::once(&output).chain(libraries.iter().copied())).unwrap();
        let mut options: Vec<String> =
            ["-d", &output.to_string_lossy(), "-classpath", &class_path.to_string_lossy()].map(str::to_owned).into();
        options.extend(["-sourcepath", "", "-g"].map(str::to_owned));
        options.extend(extra.iter().map(|o| (*o).to_owned()));
        let set = IncrementalSet {
            module_name: "m".into(),
            set_name: "main",
            cwd: self.root.clone(),
            sources: sources_of(&self.root.join("src")),
            output,
            maven_build_dir: None,
            resource_classes: BTreeSet::new(),
            options,
            libraries: libraries.iter().map(|l| (*l).clone()).collect(),
            upstream_states: Vec::new(),
            processor_path: Vec::new(),
            processor_states: Vec::new(),
            java_home: self.home.clone(),
            jvm_args: Vec::new(),
            encoding: None,
            state_file: self.root.join("state.json"),
            generated_dir: self.root.join("generated"),
            force: &BTreeSet::new(),
            jar: Path::new(JAR),
            clean: false,
        };
        let mut messages = Vec::new();
        let outcome =
            self.service.compile_incremental(&set, &CancellationToken::new(), &|_| {}, &mut messages).unwrap();
        assert!(!outcome.failed, "{messages:?}");
        outcome.compiled_files
    }

    fn output(&self, libraries: &[&PathBuf]) -> String {
        let mut class_path = vec![self.root.join("out")];
        class_path.extend(libraries.iter().map(|l| (*l).clone()));
        run_app(&class_path)
    }
}

fn lib_class(package: &str, class: &str, body: &str) -> String {
    format!("package {package};\npublic class {class} {{ {body} }}\n")
}

#[test]
fn a_changed_library_recompiles_only_the_sets_that_looked_into_it() {
    let Some(f) = LibraryFixture::new() else { return };
    let x = f.jar("x.jar", &[("l/X.java", PICK_LONG)]);
    let other = f.jar("other-1.jar", &[("o/O.java", &lib_class("o", "O", ""))]);
    write(&f.root, "src/a/A.java", &main_class("import static l.X.*;", "f(1)"));
    write(&f.root, "src/a/B.java", "package a;\nclass B {}\n");
    assert_eq!(f.compile(&[&x, &other], &[]), 2);

    // Another version of a library nothing was looked up in, one more, or the same classes again.
    let newer = f.jar("other-2.jar", &[("o/O.java", &lib_class("o", "O", "public int added;"))]);
    let third = f.jar("third.jar", &[("t/T.java", &lib_class("t", "T", ""))]);
    assert_eq!(f.compile(&[&x, &newer], &[]), 0);
    assert_eq!(f.compile(&[&newer, &third, &x], &[]), 0);
    std::thread::sleep(std::time::Duration::from_millis(1100));
    f.jar("x.jar", &[("l/X.java", PICK_LONG), ("notes.txt", "rebuilt")]);
    assert_eq!(f.compile(&[&x, &newer], &[]), 0);
    // The skipped builds keep what javac depends on: a source change stays incremental.
    write(&f.root, "src/a/B.java", "package a;\nclass B { o.O o; }\n");
    assert_eq!(f.compile(&[&x, &newer], &[]), 1);
    assert_eq!(f.compile(&[&x, &other], &[]), 2, "B now looks into o");

    // A class javac would now find first, in a jar and package it had asked for in vain.
    assert_eq!(f.output(&[&x]), "1");
    let shadow =
        f.jar("shadow.jar", &[("l/X.java", &PICK_LONG.replace("return 1", "return 3").replace("(long v)", "(int v)"))]);
    assert_eq!(f.compile(&[&shadow, &x, &other], &[]), 2);
    assert_eq!(f.output(&[&shadow, &x]), "3");
    // Hidden behind the class javac read, it changes nothing.
    assert_eq!(f.compile(&[&x, &other], &[]), 2);
    assert_eq!(f.compile(&[&x, &shadow, &other], &[]), 0);
    // Other options always compile everything.
    assert_eq!(f.compile(&[&x, &shadow, &other], &["-parameters"]), 2);
}

#[test]
fn a_reextracted_library_with_the_same_bytes_does_not_compile_from_scratch() {
    let Some(f) = LibraryFixture::new() else { return };
    let x = f.jar("x.jar", &[("l/X.java", PICK_LONG)]);
    write(&f.root, "src/a/A.java", &main_class("import static l.X.*;", "f(1)"));
    write(&f.root, "src/a/B.java", "package a;\nclass B {}\n");
    assert_eq!(f.compile(&[&x], &[]), 2);

    // purge-local-repository re-resolves the dependency: the same bytes under a new timestamp
    // must not compile the set from scratch.
    let bytes = fs::read(&x).unwrap();
    fs::write(&x, &bytes).unwrap();
    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
    fs::OpenOptions::new().write(true).open(&x).unwrap().set_modified(later).unwrap();
    assert_eq!(f.compile(&[&x], &[]), 0);

    // Different bytes still recompile the sources that looked into the library.
    f.jar("x.jar", &[("l/X.java", &PICK_LONG.replace("(long v)", "(int v)"))]);
    assert_eq!(f.compile(&[&x], &[]), 2);
}

#[test]
fn a_library_that_takes_over_a_name_or_a_constant_recompiles() {
    let Some(f) = LibraryFixture::new() else { return };
    let c = |v: u32| lib_class("l", "C", &format!("public static final int V = {v};"));
    let one = f.jar("c-1.jar", &[("l/C.java", &c(1))]);
    let two = f.jar("c-2.jar", &[("l/C.java", &c(2))]);
    write(&f.root, "src/a/A.java", &main_class("import l.*;", "C.V"));
    f.compile(&[&one], &[]);
    assert_eq!(f.output(&[]), "1");
    assert_eq!(f.compile(&[&two], &[]), 1);
    assert_eq!(f.output(&[]), "2");
    // A package-mate comes before the on-demand import.
    let mate = f.jar("mate.jar", &[("a/C.java", &c(3).replace("package l", "package a"))]);
    assert_eq!(f.compile(&[&two, &mate], &[]), 1);
    assert_eq!(f.output(&[]), "3");
}

#[test]
fn a_multi_release_library_counts_by_the_classes_of_the_target_release() {
    let Some(f) = LibraryFixture::new() else { return };
    let jar = |versioned: &str, version: &str| {
        let _ = fs::remove_dir_all(f.root.join("work"));
        for (dir, value) in [("base", "1"), ("versioned", versioned)] {
            write(&f.root, &format!("work/{dir}/X.java"), &PICK_LONG.replace("return 1", &format!("return {value}")));
            f.run("javac", &["-d", &format!("work/{dir}"), &format!("work/{dir}/X.java")]);
        }
        write(&f.root, "work/manifest", "Multi-Release: true\n");
        let to = f.root.join(format!("work/base/META-INF/versions/{version}/l"));
        fs::create_dir_all(&to).unwrap();
        fs::rename(f.root.join("work/versioned/l/X.class"), to.join("X.class")).unwrap();
        let name = format!("x-{versioned}-{version}.jar");
        f.run("jar", &["cfm", &name, "work/manifest", "-C", "work/base", "l", "-C", "work/base", "META-INF"]);
        f.root.join(name)
    };
    write(&f.root, "src/a/A.java", &main_class("import static l.X.*;", "f(1)"));
    let release = ["--release", "11"];
    assert_eq!(f.compile(&[&jar("2", "9")], &release), 1);
    assert_eq!(f.compile(&[&jar("3", "9")], &release), 1, "javac read the class for 9");
    assert_eq!(f.compile(&[&jar("1", "17")], &release), 1, "back to the plain class");
    assert_eq!(f.compile(&[&jar("2", "17")], &release), 0, "11 never sees a class for 17");
    let release = ["--release=11"];
    assert_eq!(f.compile(&[&jar("2", "17")], &release), 1, "other options");
    assert_eq!(f.compile(&[&jar("3", "17")], &release), 0, "the same release, written the other way");
}

#[test]
fn an_unknown_processor_on_the_class_path_recompiles_for_any_library() {
    let Some(f) = LibraryFixture::new() else { return };
    let processor = "package p;\npublic class P extends javax.annotation.processing.AbstractProcessor {\n  public boolean process(java.util.Set<? extends javax.lang.model.element.TypeElement> a, javax.annotation.processing.RoundEnvironment r) { return false; }\n}\n";
    let service = "META-INF/services/javax.annotation.processing.Processor";
    let p = f.jar("p.jar", &[("p/P.java", processor), (service, "p.P\n")]);
    let own = f.jar(
        "lombok.jar",
        &[("lombok/P.java", &processor.replace("package p", "package lombok")), (service, "lombok.P\n")],
    );
    let [t1, t2] = ["1", "2"]
        .map(|n| f.jar(&format!("t{n}.jar"), &[(&format!("t/T{n}.java"), &lib_class("t", &format!("T{n}"), ""))]));
    write(&f.root, "src/a/A.java", &main_class("", "1"));
    let full = ["-Xlint:-options"];
    f.compile(&[&p, &t1], &full);
    assert_eq!(f.compile(&[&p, &t2], &full), 1, "p.P may load classes of t2");
    // A self-contained one doesn't, but coming, going or changing itself counts.
    assert_eq!(f.compile(&[&own, &t2], &full), 1);
    assert_eq!(f.compile(&[&own, &t1], &full), 0);
    assert_eq!(f.compile(&[&t1], &full), 1);
    assert_eq!(f.compile(&[&own, &t1], &full), 1);
}

#[test]
fn a_compiler_plugin_on_the_class_path_recompiles_for_any_library() {
    let Some(f) = LibraryFixture::new() else { return };
    // javac 10 and later start such a plugin without an `-Xplugin` option.
    let plugin = "package p;\npublic class P implements com.sun.source.util.Plugin {\n  public String getName() { return \"P\"; }\n  public boolean autoStart() { return true; }\n  public void init(com.sun.source.util.JavacTask task, String... args) {}\n}\n";
    let p = f.jar("p.jar", &[("p/P.java", plugin), ("META-INF/services/com.sun.source.util.Plugin", "p.P\n")]);
    let [t1, t2] = ["1", "2"]
        .map(|n| f.jar(&format!("t{n}.jar"), &[(&format!("t/T{n}.java"), &lib_class("t", &format!("T{n}"), ""))]));
    write(&f.root, "src/a/A.java", &main_class("", "1"));
    f.compile(&[&t1], &[]);
    assert_eq!(f.compile(&[&p, &t1], &[]), 1, "the plugin came");
    assert_eq!(f.compile(&[&p, &t2], &[]), 1, "p.P may load classes of t2");
}

#[test]
fn mapstruct_on_the_class_path_recompiles_only_for_what_it_loads() {
    let Some(f) = LibraryFixture::new() else { return };
    let processor = "package org.mapstruct.ap;\npublic class P extends javax.annotation.processing.AbstractProcessor {\n  public boolean process(java.util.Set<? extends javax.lang.model.element.TypeElement> a, javax.annotation.processing.RoundEnvironment r) { return false; }\n}\n";
    let own = "META-INF/services/org.mapstruct.ap.spi.EnumTransformationStrategy";
    let mapstruct = f.jar(
        "mapstruct.jar",
        &[
            ("org/mapstruct/ap/P.java", processor),
            ("META-INF/services/javax.annotation.processing.Processor", "org.mapstruct.ap.P\n"),
            (own, "org.mapstruct.ap.spi.Prefix\n"),
        ],
    );
    let spi = f.jar("spi.jar", &[("META-INF/services/org.mapstruct.ap.spi.AccessorNamingStrategy", "acme.Naming\n")]);
    let lib = |name: &str, pkg: &str, class: &str| {
        f.jar(name, &[(&format!("{}/{class}.java", pkg.replace('.', "/")), &lib_class(pkg, class, ""))])
    };
    let [t1, t2] = [lib("t1.jar", "t", "T1"), lib("t2.jar", "t", "T2")];
    let joda = lib("joda.jar", "org.joda.time.format", "DateTimeFormat");
    write(&f.root, "src/a/A.java", &main_class("", "1"));
    let full = ["-Xlint:-options"];
    f.compile(&[&mapstruct, &t1], &full);
    assert_eq!(f.compile(&[&mapstruct, &t2], &full), 0);
    assert_eq!(f.compile(&[&mapstruct, &joda], &full), 1, "it checks date formats with Joda-Time");
    assert_eq!(f.compile(&[&mapstruct, &spi, &t1], &full), 1);
    assert_eq!(f.compile(&[&mapstruct, &spi, &t2], &full), 1, "acme.Naming may load classes of t2");
}

/// Modules that each fit the heap, but not together.
#[test]
fn modules_that_exceed_the_heap_together_compile_in_turn() {
    let Some((home, _)) = tools() else { return };
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    let body: String = (0..60)
        .map(|i| format!("  int f{i}(List<Integer> l) {{ return l.stream().map(x -> x + {i}).filter(x -> x > 1).collect(Collectors.toList()).size(); }}\n"))
        .collect();
    let options = |module: &str| -> Vec<String> {
        let output = root.join(module).join("out");
        fs::create_dir_all(&output).unwrap();
        ["-d", &output.to_string_lossy(), "-classpath", &output.to_string_lossy(), "-proc:none"]
            .map(str::to_owned)
            .into()
    };
    let modules = ["m0", "m1", "m2", "m3", "m4", "m5"].map(|module| {
        let sources: Vec<PathBuf> = (0..100)
            .map(|i| {
                let rel = format!("{module}/src/C{i}.java");
                write(
                    &root,
                    &rel,
                    &format!("import java.util.*;\nimport java.util.stream.*;\nclass C{i} {{\n{body}}}\n"),
                );
                root.join(rel)
            })
            .collect();
        (options(module), sources)
    });
    let key = javac::ServerKey { java_home: home, jvm_args: vec!["-Xmx120m".into()] };
    let service = JavaBuildService::default();
    let server = service.servers.server(Path::new(JAR), &key).unwrap();
    std::thread::scope(|scope| {
        for (options, sources) in &modules {
            scope.spawn(|| {
                let mut errors = Vec::new();
                let result = server.compile(options, sources, None, &CancellationToken::new(), |reply| {
                    if let javac::Reply::Diagnostic { message, .. } = reply {
                        errors.push(message.clone());
                    }
                });
                assert!(matches!(result, Ok(true)), "{result:?} {errors:?}");
            });
        }
    });
}

#[test]
fn a_constant_reaches_its_users_through_other_constants() {
    let constant =
        |class: &str, value: &str| format!("package l;\nclass {class} {{ static final int {class}_C = {value}; }}\n");
    let Some(f) = Fixture::new(&[
        ("lib/src/main/java/l/P.java", &constant("P", "1")),
        ("lib/src/main/java/l/J.java", &constant("J", "P.P_C + 1")),
        ("lib/src/main/java/l/K.java", &constant("K", "J.J_C + 1")),
        ("lib/src/main/java/l/V.java", "package l;\nclass V { int v() { return P.P_C + K.K_C; } }\n"),
        ("app/src/main/java/a/A.java", "package a;\nclass A {}\n"),
    ]) else {
        return;
    };
    assert_eq!(f.launch(false).failure, None);
    f.steps();
    // V compiles with J, before K has its new value, and again after it.
    f.write("lib/src/main/java/l/P.java", &constant("P", "2"));
    assert_eq!(
        f.steps_of_launch(),
        [
            "javac lib (main, 1 of 4 files)",
            "javac lib (main, 2 of 4 files)",
            "javac lib (main, 1 of 4 files)",
            "javac lib (main, 1 of 4 files)"
        ]
    );
}

#[test]
fn an_api_change_from_a_failed_build_still_reaches_other_modules() {
    let Some(f) = Fixture::new(&[
        ("lib/src/main/java/l/L.java", "package l;\npublic class L { public static int m() { return 1; } }\n"),
        ("lib/src/main/java/l/U.java", "package l;\nclass U { int u() { return L.m(); } }\n"),
        ("app/src/main/java/a/A.java", "package a;\nclass A { int a() { return l.L.m(); } }\n"),
    ]) else {
        return;
    };
    assert_eq!(f.launch(false).failure, None);

    // L compiles, then U, which still calls the removed method, fails lib before app compiles.
    f.write("lib/src/main/java/l/L.java", "package l;\npublic class L { public static int n() { return 1; } }\n");
    assert!(f.launch(false).failure.expect("lib fails").contains("U.java"));

    // Once lib compiles, app learns that L changed, and A fails too instead of keeping a class
    // that calls a method L no longer has.
    f.write("lib/src/main/java/l/U.java", "package l;\nclass U { int u() { return L.n(); } }\n");
    let failed = f.launch(false);
    assert!(failed.failure.expect("app fails").contains("A.java"), "{:?}", failed.messages);

    // So does a changed constant: C compiles, then U, which fails.
    f.write("app/src/main/java/a/A.java", "package a;\nclass A { int a() { return l.L.n() + l.C.X; } }\n");
    let c = |x: u32, y: &str| format!("package l;\npublic class C {{ public static final int X = {x};{y} }}\n");
    f.write("lib/src/main/java/l/C.java", &c(1, " public static int y() { return 0; }"));
    f.write("lib/src/main/java/l/U.java", "package l;\nclass U { int u() { return L.n() + C.y(); } }\n");
    assert_eq!(f.launch(false).failure, None);
    f.write("lib/src/main/java/l/C.java", &c(2, ""));
    assert!(f.launch(false).failure.expect("lib fails").contains("U.java"));
    f.write("lib/src/main/java/l/U.java", "package l;\nclass U { int u() { return L.n(); } }\n");
    f.steps();
    assert_eq!(f.launch(false).failure, None);
    let steps = f.steps();
    assert!(steps.contains(&"javac app (main, 1 file)".to_owned()), "{steps:?}");
}

#[test]
fn reads_the_compile_time_constants_of_a_class_file() {
    let Some((home, _)) = tools() else { return };
    let tmp = tempfile::tempdir().unwrap();
    write(
        tmp.path(),
        "p/Api.java",
        "package p;\npublic interface Api {\n  String BASE = \"/manage/api\";\n  String V1 = BASE + \"/1\";\n  String TEXT = \"\\0\\uD83D\\uDE00\";\n  int PORT = 8080; long BIG = 1L << 40; boolean ON = true; char SEP = '/'; double RATIO = 0.5;\n  java.util.List<String> NOT_CONSTANT = java.util.List.of();\n}\n",
    );
    let status = std::process::Command::new(home.join("bin/javac"))
        .args(["-d", "out", "p/Api.java"])
        .current_dir(tmp.path())
        .status()
        .unwrap();
    assert!(status.success());
    let constants = classfile::constant_fields(&fs::read(tmp.path().join("out/p/Api.class")).unwrap()).unwrap();
    use classfile::ConstantValue as V;
    assert_eq!(
        constants,
        [
            ("BASE".to_owned(), V::String("/manage/api".into())),
            ("V1".to_owned(), V::String("/manage/api/1".into())),
            ("TEXT".to_owned(), V::String("\0\u{1f600}".into())),
            ("PORT".to_owned(), V::Integer(8080)),
            ("BIG".to_owned(), V::Integer(1 << 40)),
            ("ON".to_owned(), V::Boolean(true)),
            ("SEP".to_owned(), V::Char('/')),
            ("RATIO".to_owned(), V::Float(0.5)),
        ]
    );
    assert_eq!(classfile::constant_fields(b"not a class"), None);
}

#[test]
fn reads_an_annotation_declaration_and_its_alias_defaults() {
    let Some((home, _)) = tools() else { return };
    let tmp = tempfile::tempdir().unwrap();
    write(
        tmp.path(),
        "p/OpenApi.java",
        "package p;\nimport java.lang.annotation.*;\n@RequestMapping\n@Target(ElementType.METHOD)\npublic @interface OpenApi {\n  @AliasFor(annotation = RequestMapping.class, attribute = \"value\")\n  String[] value() default {};\n  @AliasFor(annotation = RequestMapping.class, attribute = \"path\")\n  String[] path() default {};\n  @AliasFor(annotation = RequestMapping.class)\n  RequestMethod[] method() default RequestMethod.POST;\n}\n@interface RequestMapping {}\n@interface AliasFor { Class<?> annotation(); String attribute() default \"\"; }\nenum RequestMethod { GET, POST }\n",
    );
    let status = std::process::Command::new(home.join("bin/javac"))
        .args(["-d", "out", "p/OpenApi.java"])
        .current_dir(tmp.path())
        .status()
        .unwrap();
    assert!(status.success());
    let decl = classfile::annotation_decl(&fs::read(tmp.path().join("out/p/OpenApi.class")).unwrap()).unwrap();
    use classfile::{AnnotationUse, ElementValue as V};
    assert_eq!(decl.name, "p.OpenApi");
    assert!(decl.annotations.iter().any(|a| a.ty == "p.RequestMapping"));
    let method = decl.members.iter().find(|m| m.name == "method").unwrap();
    assert_eq!(method.ty, "p.RequestMethod[]");
    assert_eq!(method.default, Some(V::Array(vec![V::Enum { ty: "p.RequestMethod".into(), name: "POST".into() }])));
    assert_eq!(
        method.annotations,
        vec![AnnotationUse {
            ty: "p.AliasFor".into(),
            values: vec![("annotation".into(), V::Class("p.RequestMapping".into()))]
        }]
    );
    let value = decl.members.iter().find(|m| m.name == "value").unwrap();
    assert_eq!(value.default, Some(V::Array(vec![])));
    assert!(classfile::annotation_decl(b"not a class").is_none());
}

#[test]
fn reads_what_a_class_file_declares() {
    let Some((home, _)) = tools() else { return };
    let tmp = tempfile::tempdir().unwrap();
    let compile = |text: &str| {
        write(tmp.path(), "p/C.java", text);
        let status = std::process::Command::new(home.join("bin/javac"))
            .args(["-d", "out", "p/C.java"])
            .current_dir(tmp.path())
            .status()
            .unwrap();
        assert!(status.success());
        classfile::parse(&fs::read(tmp.path().join("out/p/C.class")).unwrap()).unwrap()
    };
    let a = compile(
        "package p;\nimport java.util.List;\npublic class C extends Thread implements Runnable {\n  public static final String K = \"k\";\n  @Deprecated public List<javax.swing.JButton> f;\n  public x.Y g() { return null; }\n  private int hidden() { return 1; }\n}\nclass Z {}\n"
            .replace("x.Y", "Object")
            .as_str(),
    );
    assert_eq!(a.name, "p/C");
    assert_eq!(a.super_name.as_deref(), Some("java/lang/Thread"));
    assert_eq!(a.interfaces, ["java/lang/Runnable"]);
    assert!(a.refs.contains("javax/swing/JButton"), "{:?}", a.refs);
    assert!(!a.refs.iter().any(|r| r.starts_with("java/")), "{:?}", a.refs);
    // Private members and method bodies aren't API; constants have their own fingerprint.
    let b = compile(
        "package p;\nimport java.util.List;\npublic class C extends Thread implements Runnable {\n  public static final String K = \"k\";\n  @Deprecated public List<javax.swing.JButton> f;\n  public Object g() { return \"x\"; }\n  private long hidden2() { return 1; }\n}\nclass Z {}\n",
    );
    assert_eq!((a.api, &a.constants), (b.api, &b.constants));
    let c = compile(
        "package p;\nimport java.util.List;\npublic class C extends Thread implements Runnable {\n  public static final String K = \"changed\";\n  @Deprecated public List<javax.swing.JButton> f;\n  public Object g() { return \"x\"; }\n}\nclass Z {}\n",
    );
    assert_eq!(a.api, c.api);
    assert_ne!(a.constants, c.constants);
    let d = compile(
        "package p;\nimport java.util.List;\npublic class C extends Thread implements Runnable {\n  public static final String K = \"k\";\n  @Deprecated public List<javax.swing.JLabel> f;\n  public Object g() { return \"x\"; }\n}\nclass Z {}\n",
    );
    assert_ne!(a.api, d.api);

    // A change between supplementary characters must invalidate callers that inlined K.
    let first = compile(r#"package p; public class C { public static final String K = "\uD83D\uDE00"; }"#);
    let second = compile(r#"package p; public class C { public static final String K = "\uD83D\uDE01"; }"#);
    assert_ne!(first.constants, second.constants);
}

#[test]
fn follows_api_changes_through_the_log() {
    let mut state = SetState { generation: 1, ..Default::default() };
    let changes = |classes: &[&str], names: &[&str]| {
        let set = |names: &[&str]| names.iter().map(|n| (*n).to_owned()).collect();
        incremental::Changes { classes: set(classes), names: set(names) }
    };
    // As the sets compiled against it read the recorded state.
    let since = |state: &SetState, generation| {
        // Not a `NamedTempFile`: Windows can refuse to replace a file that is open.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        model::write_json(&path, state).unwrap();
        incremental::ApiLog::load(&path).unwrap().changes_since(generation)
    };
    state.log(2, changes(&["a/A"], &["X"]), false);
    state.log(3, changes(&["a/B"], &[]), false);
    assert_eq!(since(&state, 3), Some(changes(&[], &[])));
    assert_eq!(since(&state, 2), Some(changes(&["a/B"], &[])));
    assert_eq!(since(&state, 1), Some(changes(&["a/A", "a/B"], &["X"])));
    // Unknown generations, and a log entry where everything changed, mean everything.
    assert_eq!(since(&state, 0), None);
    state.log(4, changes(&[], &[]), true);
    assert_eq!(since(&state, 3), None);
}

#[test]
fn finds_the_sources_that_name_a_constant() {
    let names: BTreeSet<String> = ["MAX".to_owned()].into();
    let mentions = |text: &[u8]| incremental::mentions(text, &names);
    assert!(mentions(b"int a = Limits.MAX;"));
    assert!(mentions(b"int a = \\u004dA\\uu0058+1;"));
    assert!(!mentions(b"int a = MAX_SIZE + Limits.CMAX; // \\u4e2d \\"));
    // GBK text next to it, and UTF-16.
    assert!(mentions(b"/* \xd6\xd0 */MAX"));
    assert!(mentions(b"M\0A\0X\0"));
    assert!(incremental::mentions(b"int a;", &["\u{4e2d}".to_owned()].into()));
}

#[test]
fn ant_patterns_match_like_maven() {
    assert!(ant_match("**/*.java", "a/b/C.java"));
    assert!(ant_match("**/*.java", "C.java"));
    assert!(ant_match("com/acme/**", "com/acme/x/Y.java"));
    assert!(!ant_match("com/acme/**", "com/other/Y.java"));
    assert!(ant_match("**/generated/", "x/generated/Y.java"));
    assert!(ant_match("**/*Test?.java", "a/FooTest1.java"));
    assert!(!ant_match("*.java", "a/B.java"));
}

#[test]
fn javac_options_follow_the_compiler_configuration() {
    let set = SourceSet {
        output: PathBuf::from("/o"),
        compiler: Some(CompilerConfig {
            release: Some("17".into()),
            source: Some("1.8".into()),
            encoding: Some("UTF-8".into()),
            parameters: Some(true),
            debuglevel: Some("lines,vars".into()),
            proc: Some("none".into()),
            processor_path: Some(vec![PathBuf::from("/p.jar")]),
            annotation_processors: Some(vec!["a.P".into()]),
            compiler_args: vec!["-Xlint:unchecked".into()],
            compiler_arguments: [("Akey=v".to_owned(), None)].into(),
            show_warnings: Some(false),
            ..Default::default()
        }),
        ..Default::default()
    };
    let args = javac_options(&set, &[PathBuf::from("/lib.jar")], Path::new("/gen"), Some(21), None);
    let joined = args.join(" ");
    let separator = if cfg!(windows) { ";" } else { ":" };
    assert!(joined.starts_with(&format!("-d /o -classpath /o{separator}/lib.jar -sourcepath  -s /gen")), "{joined}");
    for expected in [
        "-processorpath /p.jar",
        "-processor a.P",
        "-proc:none",
        "-g",
        "-parameters",
        "-nowarn",
        "-encoding UTF-8",
        "--release 17",
        "-Akey=v",
    ] {
        assert!(joined.contains(expected), "{expected} in {joined}");
    }
    assert!(joined.ends_with("-Xlint:unchecked"), "{joined}");
    // JDK 8 has no --release: source and target instead.
    let old = javac_options(&set, &[], Path::new("/gen"), Some(8), None).join(" ");
    assert!(old.contains("-source 1.8") && !old.contains("--release"), "{old}");
}

#[test]
fn javac_options_uses_fallback_encoding_only_when_build_declares_none() {
    let options = |compiler: CompilerConfig, fallback: Option<&str>| {
        let set = SourceSet { output: PathBuf::from("/o"), compiler: Some(compiler), ..Default::default() };
        javac_options(&set, &[], Path::new("/gen"), Some(21), fallback)
    };
    fn encodings(args: &[String]) -> Vec<&str> {
        args.windows(2).filter(|w| w[0] == "-encoding").map(|w| w[1].as_str()).collect()
    }

    // No build encoding -> fallback applies.
    let with_fallback = options(CompilerConfig::default(), Some("GBK"));
    assert_eq!(encodings(&with_fallback), ["GBK"]);
    assert_eq!(explicit_encoding_arg(&with_fallback), Some("GBK"));

    // No build encoding and no fallback -> no `-encoding` flag added.
    let without_fallback = options(CompilerConfig::default(), None);
    assert!(encodings(&without_fallback).is_empty());
    assert_eq!(explicit_encoding_arg(&without_fallback), None);

    // Explicit `<encoding>` / `options.encoding` in build file wins over fallback.
    let from_build = options(CompilerConfig { encoding: Some("UTF-8".into()), ..Default::default() }, Some("GBK"));
    assert_eq!(encodings(&from_build), ["UTF-8"]);
    assert_eq!(explicit_encoding_arg(&from_build), Some("UTF-8"));

    // Explicit `-encoding` in `compilerArgs` also wins over fallback.
    let from_args = options(
        CompilerConfig { compiler_args: vec!["-encoding".into(), "ISO-8859-1".into()], ..Default::default() },
        Some("GBK"),
    );
    assert_eq!(encodings(&from_args), ["ISO-8859-1"]);
    assert_eq!(explicit_encoding_arg(&from_args), Some("ISO-8859-1"));
}

#[test]
fn javac_options_join_annotation_processor_arguments() {
    // javac's -A option is adjacent (`-Akey=value`): a value in a separate argument is read
    // as a source file name and fails the build. maven-compiler-plugin joins the map form
    // like this, so a POM that compiles with `mvn compile` must compile here too (#10063).
    let set = SourceSet {
        output: PathBuf::from("/o"),
        compiler: Some(CompilerConfig {
            compiler_arguments: [
                ("AmoduleName".to_owned(), Some("testcenter-framework".to_owned())),
                ("Xlint:all".to_owned(), Some("v".to_owned())),
            ]
            .into(),
            ..Default::default()
        }),
        ..Default::default()
    };
    let args = javac_options(&set, &[], Path::new("/gen"), Some(21), None);
    assert!(args.iter().any(|a| a == "-AmoduleName=testcenter-framework"), "{args:?}");
    assert!(!args.iter().any(|a| a == "-AmoduleName" || a == "testcenter-framework"), "{args:?}");
    // Other map-form arguments stay two arguments, as maven-compiler-plugin passes them.
    let key = args.iter().position(|a| a == "-Xlint:all").expect("-Xlint:all");
    assert_eq!(args.get(key + 1).map(String::as_str), Some("v"), "{args:?}");
}

#[test]
fn javac_options_isolate_only_implicit_processor_discovery() {
    let tmp = tempfile::tempdir().unwrap();
    let output = tmp.path().join("classes");
    let options = |extra: &[&str]| {
        let compiler =
            CompilerConfig { compiler_args: extra.iter().map(|s| s.to_string()).collect(), ..Default::default() };
        let set = SourceSet { output: output.clone(), compiler: Some(compiler), ..Default::default() };
        javac_options(&set, &[output.clone(), "dep.jar".into()], tmp.path(), Some(25), None)
    };
    assert!(!options(&[]).iter().any(|arg| arg == "-processorpath"));
    write(&output, "META-INF/services/javax.annotation.processing.Processor", "proc.P\n");
    let args = options(&[]);
    let cp = args.windows(2).find(|pair| pair[0] == "-classpath").unwrap();
    assert_eq!(std::env::split_paths(&cp[1]).next(), Some(output.clone()));
    assert!(args.windows(2).any(|pair| pair == ["-processorpath", "dep.jar"]));
    for extra in [
        &["-proc:none"][..],
        &["-processor", "p.P"],
        &["--processor-path=other.jar"],
        &["--processor-module-path", "mods"],
    ] {
        assert!(!options(extra).iter().any(|arg| arg == "-processorpath"));
    }
    assert_eq!(options(&["-processorpath", "other.jar"]).iter().filter(|arg| *arg == "-processorpath").count(), 1);
}

#[test]
fn javac_options_keep_class_path_processors_running_on_jdk_23() {
    let set = |release: Option<&str>, proc: Option<&str>, processor_path: Option<Vec<PathBuf>>| SourceSet {
        output: PathBuf::from("/o"),
        compiler: Some(CompilerConfig {
            release: release.map(str::to_owned),
            proc: proc.map(str::to_owned),
            processor_path,
            ..Default::default()
        }),
        ..Default::default()
    };
    let proc = |set: &SourceSet, jdk: Option<u32>| {
        javac_options(set, &[], Path::new("/gen"), jdk, None)
            .into_iter()
            .filter(|a| a.starts_with("-proc:"))
            .collect::<Vec<_>>()
    };
    assert_eq!(proc(&set(Some("8"), None, None), Some(25)), ["-proc:full"]);
    assert_eq!(proc(&set(Some("17"), None, None), Some(23)), ["-proc:full"]);
    assert_eq!(proc(&set(Some("23"), None, None), Some(23)), ["-proc:full"]);
    assert_eq!(proc(&set(Some("23"), None, None), Some(25)), ["-proc:full"]);
    // The usual Java 8 POM sets only `maven.compiler.source` / `target`.
    let source_only = SourceSet {
        output: PathBuf::from("/o"),
        compiler: Some(CompilerConfig { source: Some("1.8".into()), target: Some("1.8".into()), ..Default::default() }),
        ..Default::default()
    };
    assert_eq!(proc(&source_only, Some(25)), ["-proc:full"]);
    assert!(proc(&set(Some("8"), None, None), Some(21)).is_empty());
    assert!(proc(&set(Some("8"), None, None), None).is_empty());
    assert_eq!(proc(&set(None, None, None), Some(25)), ["-proc:full"]);
    // The project's choice, and Gradle's processor path (empty: Gradle runs no processors).
    assert_eq!(proc(&set(Some("8"), Some("none"), None), Some(25)), ["-proc:none"]);
    assert_eq!(proc(&set(Some("23"), Some("only"), None), Some(25)), ["-proc:only"]);
    assert!(proc(&set(Some("8"), None, Some(Vec::new())), Some(25)).is_empty());
    assert_eq!(proc(&set(Some("23"), None, Some(vec![PathBuf::from("/p.jar")])), Some(25)), ["-proc:full"]);
}

#[test]
fn javac_options_always_keep_debug_info() {
    // `<debug>false</debug>` makes Maven pass `-g:none`; the IDE's build still emits the line
    // numbers and variables the debugger needs (#7786).
    let set = SourceSet {
        output: PathBuf::from("/o"),
        compiler: Some(CompilerConfig {
            debug: Some(false),
            debuglevel: Some("source".into()),
            compiler_args: vec!["-g:none".into(), "-Xlint:all".into()],
            compiler_argument: Some("-g:source -Xlint:none".into()),
            compiler_arguments: [("g:none".to_owned(), None)].into(),
            ..Default::default()
        }),
        ..Default::default()
    };
    let args = javac_options(&set, &[], Path::new("/gen"), Some(21), None);
    let debug: Vec<_> = args.iter().filter(|a| a.starts_with("-g")).collect();
    assert_eq!(debug, ["-g"], "{args:?}");
    assert!(args.iter().any(|a| a == "-Xlint:all") && args.iter().any(|a| a == "-Xlint:none"), "{args:?}");
}

#[test]
fn javac_options_drop_launcher_only_options() {
    // `-J...` is a launcher option: `javac`'s executable consumes it before the compiler sees
    // the option, and in process it is an invalid flag that fails the build (#9560). Maven
    // drops it too when it doesn't fork, which is why `mvn compile` accepts such a POM.
    let set = |compiler: CompilerConfig| SourceSet {
        output: PathBuf::from("/o"),
        compiler: Some(compiler),
        ..Default::default()
    };
    let plain = CompilerConfig {
        release: Some("17".into()),
        parameters: Some(true),
        compiler_args: vec!["-Xlint:unchecked".into(), "-Xlint:processing".into(), "-parameters".into()],
        compiler_argument: Some("-Xlint:none -Xlint:deprecation".into()),
        compiler_arguments: [("Xlint:all".to_owned(), Some("v".to_owned()))].into(),
        ..Default::default()
    };
    let mut launcher = plain.clone();
    launcher.compiler_args.insert(2, "-J-Duser.language=en_us".into());
    launcher.compiler_args.push("-J-Xmx2g".into());
    launcher.compiler_argument = Some("-J-Duser.language=en_us -Xlint:none -J-Xmx2g -Xlint:deprecation".into());
    launcher.compiler_arguments.insert("J-Duser.language=en_us".to_owned(), None);

    let options = javac_options(&set(launcher), &[], Path::new("/gen"), Some(21), None);
    let plain_options = javac_options(&set(plain), &[], Path::new("/gen"), Some(21), None);
    assert!(!options.iter().any(|a| a.starts_with("-J")), "{options:?}");
    // Only the launcher options go: the other arguments, and their order, stay as Maven passes them.
    for kept in ["-Xlint:unchecked", "-Xlint:processing", "-parameters", "-Xlint:all", "v", "-Xlint:none"] {
        assert!(plain_options.iter().any(|a| a == kept), "{kept} in {plain_options:?}");
    }
    assert_eq!(options, plain_options);
}

#[test]
fn builds_gradle_projects_with_javac_and_only_what_changed() {
    let Some(f) = Fixture::gradle(&[
        (
            "lib/src/main/java/l/L.java",
            "package l;\npublic class L { public static String name() { return \"lib\"; } }\n",
        ),
        (
            "app/src/main/java/a/A.java",
            "package a;\npublic class A { public static void main(String[] args) { System.out.println(l.L.name()); } }\n",
        ),
        ("app/src/main/resources/app.properties", "version=${version}\n"),
        ("app/src/test/java/a/ATest.java", "package a;\npublic class ATest { String s = l.L.name(); }\n"),
    ]) else {
        return;
    };
    let steps = f.steps_of_launch();
    assert_eq!(steps.len(), 3, "{steps:?}");
    assert!(steps[0].contains("openideaBuildModel"), "{steps:?}");
    assert!(steps[1].starts_with("javac lib (main"), "{steps:?}");
    assert!(steps[2].starts_with("javac app (main"), "{steps:?}");
    assert!(f.out("t.lib/classes/l/L.class").is_file());
    assert!(f.out("t.app/classes/a/A.class").is_file());
    assert_eq!(fs::read_to_string(f.out("t.app/classes/app.properties")).unwrap(), "version=1\n");
    // Gradle's own outputs stay untouched.
    assert!(!f.root.join("app/build/classes").exists());

    let built = f.launch(false);
    assert!(built.class_paths.iter().any(|p| p.ends_with("t.lib/classes")), "{:?}", built.class_paths);
    assert!(!built.class_paths.iter().any(|p| p.extension().is_some_and(|e| e == "jar")), "{:?}", built.class_paths);
    assert_eq!(f.steps(), Vec::<String>::new(), "nothing changed");

    f.write(
        "app/src/main/java/a/A.java",
        "package a;\npublic class A { public static void main(String[] args) { System.out.println(l.L.name() + 1); } }\n",
    );
    let steps = f.steps_of_launch();
    assert_eq!(steps.len(), 1, "{steps:?}");
    assert!(steps[0].starts_with("javac app (main"), "{steps:?}");

    f.write("app/src/main/resources/app.properties", "version=${version}\nname=app\n");
    let steps = f.steps_of_launch();
    assert_eq!(steps.len(), 1, "{steps:?}");
    assert!(steps[0].contains(":app:processResources"), "{steps:?}");
    assert_eq!(fs::read_to_string(f.out("t.app/classes/app.properties")).unwrap(), "version=1\nname=app\n");

    // Tests compile against the main classes.
    f.steps();
    let built = f.launch(true);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert!(f.out("t.app/test-classes/a/ATest.class").is_file());

    // A changed build script prepares again.
    f.write("lib/build.gradle", "// changed\n");
    let steps = f.steps_of_launch();
    assert!(steps[0].contains("openideaBuildModel"), "{steps:?}");

    // An error is a javac diagnostic on the source.
    f.write("lib/src/main/java/l/L.java", "package l;\npublic class L { public static String name() { return 1; } }\n");
    let built = f.launch(false);
    assert!(built.failure.is_some());
    let error = built.messages.iter().find(|m| m.severity == Severity::Error).expect("an error");
    assert_eq!(error.path.as_deref(), Some(f.root.join("lib/src/main/java/l/L.java").as_path()));
}

#[test]
fn builds_gradle_projects_that_enable_isolated_projects() {
    let Some(f) = Fixture::gradle(&[
        (
            "gradle.properties",
            "org.gradle.daemon=false\norg.gradle.configuration-cache=true\norg.gradle.isolated-projects=true\norg.gradle.unsafe.isolated-projects=true\n",
        ),
        ("app/src/main/java/a/A.java", "package a;\npublic class A {}\n"),
    ]) else {
        return;
    };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}\n{}", built.messages, build_output_tail(&f.events.lock().unwrap()));
    assert!(f.out("t.app/classes/a/A.class").is_file());
}

/// The prepare script uses nothing deprecated: Gradle would fail these builds for it.
#[test]
fn builds_gradle_projects_that_fail_on_deprecated_features() {
    let Some(f) = Fixture::gradle(&[
        ("gradle.properties", "org.gradle.daemon=false\norg.gradle.warning.mode=fail\n"),
        ("app/src/main/java/a/A.java", "package a;\npublic class A {}\n"),
    ]) else {
        return;
    };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}\n{}", built.messages, build_output_tail(&f.events.lock().unwrap()));
    assert!(f.out("t.app/classes/a/A.class").is_file());
}

#[test]
fn leaves_gradle_projects_with_other_compilers_to_gradle() {
    let Some(f) = Fixture::gradle(&[
        ("app/build.gradle", "apply plugin: 'groovy'\ndependencies { implementation project(':lib') }\n"),
        ("app/src/main/java/a/A.java", "package a;\npublic class A {}\n"),
    ]) else {
        return;
    };
    let jdk = |_: Option<u32>| None;
    let build = JavaBuild {
        root: &f.root,
        model: &f.model,
        cache: &f.cache,
        jar: Path::new(JAR),
        jar_version: "test",
        local_repo: None,
        ignored_maven_compile_goals: &[],
        javac_heap_mb: None,
        javac_vm_options: &[],
        service: &f.service,
        jdk: &jdk,
        fallback_encoding: None,
    };
    let target = Target::Launch { module: &f.root.join("app"), test: false, include_provided: false };
    match build.build(target, BuildKind::Build, &CancellationToken::new(), &|_| {}) {
        Ok(Built::Unsupported(reason)) => assert!(reason.contains("GroovyCompile"), "{reason}"),
        Ok(Built::Done(outputs)) => panic!("built: {outputs:?}"),
        Err(e) => panic!("{e:?}"),
    }
}

/// The `.java` files `java_sources` lists for one source root.
fn sources_of(root: &Path) -> Vec<PathBuf> {
    let set = SourceSet { source_roots: vec![root.to_path_buf()], ..Default::default() };
    java_sources(&set, &CancellationToken::new()).unwrap()
}

#[cfg(unix)]
#[test]
fn java_sources_follow_directory_links_and_keep_the_linked_spelling() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let root = base.join("app/src/main/java");
    write(&root, "a/A.java", "package a;\nclass A {}\n");
    write(&base, "shared/b/B.java", "package b;\npublic class B {}\n");
    write(&base, "shared/b/c/C.java", "package b.c;\npublic class C {}\n");
    symlink(base.join("shared/b"), root.join("b")).unwrap();
    // A link to a file was already listed; it stays listed.
    write(&base, "shared/D.java", "package d;\npublic class D {}\n");
    fs::create_dir_all(root.join("d")).unwrap();
    symlink(base.join("shared/D.java"), root.join("d/D.java")).unwrap();
    // A broken link is skipped.
    symlink(base.join("missing"), root.join("gone")).unwrap();
    // javac and the debugger get the path the user opened, not the link's target.
    assert_eq!(
        sources_of(&root),
        [root.join("a/A.java"), root.join("b/B.java"), root.join("b/c/C.java"), root.join("d/D.java")]
    );
}

#[cfg(unix)]
#[test]
fn java_sources_stop_at_link_cycles() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let root = base.join("src");
    write(&root, "a/A.java", "package a;\nclass A {}\n");
    write(&base, "shared/b/B.java", "package b;\npublic class B {}\n");
    symlink(&root, root.join("a/up")).unwrap();
    symlink(".", root.join("a/here")).unwrap();
    symlink(base.join("shared/b"), root.join("b")).unwrap();
    symlink(base.join("shared"), base.join("shared/b/back")).unwrap();
    assert_eq!(sources_of(&root), [root.join("a/A.java"), root.join("b/B.java")]);
}

#[cfg(unix)]
#[test]
fn java_sources_follow_links_that_share_a_folder() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    write(&base, "shared/s/S.java", "package s;\npublic class S {}\n");
    let shared = base.join("shared/s");
    // Each module links the same folder into its own sources: every one of them compiles it.
    let (one, two) = (base.join("one/src"), base.join("two/src"));
    for root in [&one, &two] {
        fs::create_dir_all(root).unwrap();
        symlink(&shared, root.join("s")).unwrap();
    }
    assert_eq!(sources_of(&one), [one.join("s/S.java")]);
    assert_eq!(sources_of(&two), [two.join("s/S.java")]);
    // Within one source set a file reached through two links is listed once, real entries before links, then by name.
    let three = base.join("three/src");
    fs::create_dir_all(three.join("x")).unwrap();
    symlink(&shared, three.join("s")).unwrap();
    symlink(&shared, three.join("x/s")).unwrap();
    assert_eq!(sources_of(&three), [three.join("x/s/S.java")]);
}

#[cfg(unix)]
#[test]
fn java_sources_list_a_file_reached_through_two_paths_once() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("src");
    write(&root, "p/C.java", "package p;\npublic class C {}\n");
    symlink(root.join("p"), root.join("alias")).unwrap();
    symlink(root.join("p/C.java"), root.join("C.java")).unwrap();
    // The real folder comes before the links to it.
    assert_eq!(sources_of(&root), [root.join("p/C.java")]);
}

#[test]
fn java_sources_match_each_nested_root_against_its_own_paths() {
    // Without links the listing is what it was before links were followed: a file the outer
    // root's relative path excludes is still listed through the inner root.
    let tmp = tempfile::tempdir().unwrap();
    let outer = ide_core::canonicalize(tmp.path()).unwrap();
    let inner = outer.join("inner");
    write(&outer, "inner/X.java", "class X {}\n");
    write(&outer, "Y.java", "class Y {}\n");
    let set = SourceSet {
        source_roots: vec![outer.clone(), inner.clone()],
        compiler: Some(CompilerConfig { excludes: vec!["inner/**".into()], ..Default::default() }),
        ..Default::default()
    };
    assert_eq!(java_sources(&set, &CancellationToken::new()).unwrap(), [outer.join("Y.java"), inner.join("X.java")]);
}

#[test]
fn java_sources_find_a_file_deep_in_plain_folders() {
    // Iterative walk with one folder open at a time: avoids exhausting file descriptors under
    // macOS's default limit of 256 and avoids overflowing Windows' 1-2 MB thread stack in deep
    // trees. Target 3000 levels on Windows (long paths up to 32,767 chars); on Unix, cap to the
    // deepest path that fits under PATH_MAX (1024 bytes on macOS, 4096 bytes on Linux).
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    let max_path_bytes: Option<usize> = if cfg!(target_os = "macos") {
        Some(1020)
    } else if cfg!(unix) {
        Some(4090)
    } else {
        None
    };
    let target_depth = 3000;
    let depth = match max_path_bytes {
        Some(limit) => target_depth.min(limit.saturating_sub(root.as_os_str().len() + "/C.java".len()) / 2),
        None => target_depth,
    };
    assert!(depth >= 300, "temp root too long for deep folder test: {}", root.display());

    let mut dir = root.clone();
    for _ in 0..depth {
        dir.push("d");
        fs::create_dir(&dir).unwrap();
    }
    let file = dir.join("C.java");
    fs::write(&file, "class C {}\n").unwrap();

    let set = SourceSet { source_roots: vec![root], ..Default::default() };
    let found = java_sources(&set, &CancellationToken::new()).unwrap();

    // Remove iteratively so deep trees don't rely on recursive directory removal.
    fs::remove_file(&file).unwrap();
    for _ in 0..depth {
        fs::remove_dir(&dir).unwrap();
        dir.pop();
    }
    assert_eq!(found, [file]);
}

#[cfg(unix)]
#[test]
fn compiles_the_other_spelling_when_the_kept_link_goes() {
    use std::os::unix::fs::symlink;
    let Some(f) = Fixture::new(&[
        ("app/src/main/java/a/A.java", "package a;\nclass A { p.C c; }\n"),
        ("shared/p/C.java", "package p;\npublic class C {}\n"),
    ]) else {
        return;
    };
    let java = f.root.join("app/src/main/java");
    symlink(f.root.join("shared/p"), java.join("p")).unwrap();
    symlink(f.root.join("shared/p"), java.join("z")).unwrap();
    f.steps_of_launch();
    let class = f.out("t.app/classes/p/C.class");
    assert!(class.is_file());

    // The class keeps its source through the link that is left.
    fs::remove_file(java.join("p")).unwrap();
    let steps = f.steps_of_launch();
    assert!(class.is_file(), "C.class is gone after {steps:?}");
    assert!(f.steps_of_launch().is_empty());
}

#[cfg(unix)]
#[test]
fn builds_and_recompiles_sources_under_a_linked_folder() {
    let Some(f) = Fixture::new(&[
        ("app/src/main/java/a/A.java", "package a;\nclass A { int a() { return new b.B().b(); } }\n"),
        ("shared/b/B.java", "package b;\npublic class B { public int b() { return 1; } }\n"),
    ]) else {
        return;
    };
    std::os::unix::fs::symlink(f.root.join("shared/b"), f.root.join("app/src/main/java/b")).unwrap();
    let steps = f.steps_of_launch();
    assert!(steps.contains(&"javac app (main, 2 files)".to_owned()), "{steps:?}");
    assert!(f.steps_of_launch().is_empty());

    // An edit behind the link is seen through it.
    f.write("shared/b/B.java", "package b;\npublic class B { public int b() { return 2; } }\n");
    assert_eq!(f.steps_of_launch(), ["javac app (main, 1 of 2 files)"]);

    // Errors name the file as it sits under the source root.
    f.write("shared/b/B.java", "package b;\npublic class B { public int b() { return \"\"; } }\n");
    let failed = f.launch(false);
    let error = failed.messages.iter().find(|m| m.severity == Severity::Error).expect("an error");
    assert_eq!(
        error.path.as_deref(),
        Some(f.root.join("app/src/main/java/b/B.java").as_path()),
        "{:?}",
        failed.messages
    );
}

#[cfg(unix)]
#[test]
fn resources_under_a_linked_folder_are_copied_refreshed_and_pruned() {
    let Some(f) =
        Fixture::new(&[("app/src/main/java/a/A.java", "package a;\npublic class A {}\n"), ("shared/r/x.txt", "one\n")])
    else {
        return;
    };
    fs::create_dir_all(f.root.join("app/src/main/resources")).unwrap();
    std::os::unix::fs::symlink(f.root.join("shared/r"), f.root.join("app/src/main/resources/r")).unwrap();
    assert_eq!(f.launch(false).failure, None);
    assert_eq!(fs::read_to_string(f.out("t.app/classes/r/x.txt")).unwrap(), "one\n");

    // An edit behind the link reaches the copy the launch reads.
    f.write("shared/r/x.txt", "two\n");
    let steps = f.steps_of_launch();
    assert!(steps.iter().any(|s| s.contains(MAVEN_RESOURCES)), "{steps:?}");
    assert_eq!(fs::read_to_string(f.out("t.app/classes/r/x.txt")).unwrap(), "two\n");

    // So does a file deleted behind it.
    fs::remove_file(f.root.join("shared/r/x.txt")).unwrap();
    f.steps_of_launch();
    assert!(!f.out("t.app/classes/r/x.txt").exists(), "the removed resource stays on the classpath");
}

#[cfg(unix)]
#[test]
fn java_sources_keep_a_valid_link_when_an_earlier_alias_is_excluded() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let root = base.join("src/main/java");
    write(&base, "shared/one/p/C.java", "package p;\npublic class C {}\n");
    fs::create_dir_all(&root).unwrap();
    symlink(base.join("shared/one"), root.join("a")).unwrap();
    symlink(base.join("shared/one"), root.join("z")).unwrap();
    let set = SourceSet {
        source_roots: vec![root.clone()],
        compiler: Some(CompilerConfig { excludes: vec!["a/**".into()], ..Default::default() }),
        ..Default::default()
    };
    assert_eq!(java_sources(&set, &CancellationToken::new()).unwrap(), [root.join("z/p/C.java")]);
}

#[cfg(unix)]
#[test]
fn excluded_link_alias_does_not_drop_compiled_classes() {
    use std::os::unix::fs::symlink;
    let pom = APP_POM.replace(
        "</build>",
        concat!(
            "<plugins><plugin><artifactId>maven-compiler-plugin</artifactId>",
            "<configuration><excludes><exclude>a/**</exclude></excludes></configuration>",
            "</plugin></plugins></build>",
        ),
    );
    let Some(f) = Fixture::new(&[("app/pom.xml", &pom), ("shared/one/p/C.java", "package p;\npublic class C {}\n")])
    else {
        return;
    };
    let java = f.root.join("app/src/main/java");
    fs::create_dir_all(&java).unwrap();
    symlink(f.root.join("shared/one"), java.join("z")).unwrap();
    f.steps_of_launch();
    let class = f.out("t.app/classes/p/C.class");
    assert!(class.is_file());

    // Adding an excluded link to the same folder must not hide the surviving link or delete its class.
    symlink(f.root.join("shared/one"), java.join("a")).unwrap();
    let steps = f.steps_of_launch();
    assert!(class.is_file(), "C.class is gone after {steps:?}");
    assert!(steps.is_empty(), "{steps:?}");
}

#[cfg(unix)]
#[test]
fn java_sources_prefer_a_plain_path_over_an_earlier_linked_alias() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("src/main/java");
    write(&root, "p/C.java", "package p;\npublic class C {}\n");
    fs::create_dir_all(root.join("a")).unwrap();
    symlink(root.join("p"), root.join("a/link")).unwrap();
    assert_eq!(sources_of(&root), [root.join("p/C.java")]);
}

#[cfg(unix)]
#[test]
fn recompiles_a_single_file_through_either_the_plain_or_linked_spelling() {
    use std::os::unix::fs::symlink;
    let Some(f) = Fixture::new(&[("app/src/main/java/p/C.java", "package p;\npublic class C {}\n")]) else {
        return;
    };
    f.steps_of_launch();
    let java = f.root.join("app/src/main/java");
    assert!(f.out("t.app/classes/p/C.class").is_file());

    // Adding a link under an earlier directory keeps the plain spelling and still lets Recompile
    // hit through either spelling.
    fs::create_dir_all(java.join("a")).unwrap();
    symlink(java.join("p"), java.join("a/link")).unwrap();
    let second = f.steps_of_launch();

    f.steps();
    assert_eq!(f.build(Target::File(&java.join("p/C.java"))).failure, None);
    assert_eq!(f.steps(), ["javac app (main, 1 file)"]);

    f.steps();
    assert_eq!(f.build(Target::File(&java.join("a/link/C.java"))).failure, None);
    assert_eq!(f.steps(), ["javac app (main, 1 file)"]);

    assert!(second.is_empty(), "{second:?}");
}

#[test]
fn generated_sources_compile_their_originating_source() {
    let root = PathBuf::from("/p");
    let mut sources = BTreeMap::new();
    sources.insert(root.join("A.java"), (1, 2));
    let mut origins = BTreeMap::new();
    origins.insert(root.join("gen/AImpl.java"), root.join("A.java"));
    assert_eq!(compile_source(root.join("gen/AImpl.java"), &origins, &sources), Some(root.join("A.java")));
    // A processor's output may be another processor's input.
    origins.insert(root.join("gen/B.java"), root.join("gen/AImpl.java"));
    assert_eq!(compile_source(root.join("gen/B.java"), &origins, &sources), Some(root.join("A.java")));
    assert_eq!(compile_source(root.join("gen/C.java"), &origins, &sources), None);
}

#[test]
fn a_generated_source_without_a_known_origin_is_unattributed() {
    let root = PathBuf::from("/p");
    let mut origins = BTreeMap::new();
    origins.insert(root.join("gen/AImpl.java"), root.join("A.java"));
    let known = |path: &Path| (path == root.join("A.java").as_path()).then(|| path.to_path_buf());
    assert_eq!(resolve_generated(&root.join("gen/AImpl.java"), &origins, &known), Some(root.join("A.java")));
    assert_eq!(resolve_generated(&root.join("gen/Orphan.java"), &origins, &known), None);
}

/// Compiles annotation processor `proc.P` from `source` into a directory for `-processorpath`.
fn processor_dir(root: &Path, source: &str) -> PathBuf {
    let home = PathBuf::from(std::env::var_os("JAVA_HOME").unwrap());
    let src = root.join("processor/proc/P.java");
    write(root, "processor/proc/P.java", source);
    let out = root.join("processor-classes");
    let status = std::process::Command::new(home.join("bin/javac")).arg("-d").arg(&out).arg(&src).status().unwrap();
    assert!(status.success());
    out
}

/// `app`'s POM running `proc.P` from `dir` over its sources.
fn app_pom_with_processor(dir: &Path) -> String {
    APP_POM.replace(
        "</build>",
        &format!(
            concat!(
                "<plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration><compilerArgs>",
                "<arg>-processorpath</arg><arg>{}</arg><arg>-processor</arg><arg>proc.P</arg>",
                "</compilerArgs></configuration></plugin></plugins></build>",
            ),
            dir.display()
        ),
    )
}

const PROCESSOR_IMPORTS: &str = "package proc;\nimport java.io.Writer;\nimport java.util.*;\nimport javax.annotation.processing.*;\nimport javax.lang.model.SourceVersion;\nimport javax.lang.model.element.*;\nimport javax.tools.StandardLocation;\n";

#[test]
fn an_aggregating_processors_resource_keeps_every_source_after_an_incremental_change() {
    let tmp = tempfile::tempdir().unwrap();
    if tools().is_none() {
        return;
    }
    // Like AutoService: one resource listing every annotated class of the compilation.
    let dir = processor_dir(
        tmp.path(),
        &format!(
            "{PROCESSOR_IMPORTS}@SupportedAnnotationTypes(\"p.Svc\")\npublic class P extends AbstractProcessor {{\n  private final Set<String> names = new TreeSet<>();\n  @Override public SourceVersion getSupportedSourceVersion() {{ return SourceVersion.latestSupported(); }}\n  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {{\n    for (TypeElement a : annotations) for (Element e : env.getElementsAnnotatedWith(a)) names.add(((TypeElement) e).getQualifiedName().toString());\n    if (env.processingOver()) {{\n      try (Writer w = processingEnv.getFiler().createResource(StandardLocation.CLASS_OUTPUT, \"\", \"META-INF/services/p.Api\").openWriter()) {{\n        for (String n : names) w.write(n + \"\\n\");\n      }} catch (Exception ex) {{ throw new RuntimeException(ex); }}\n    }}\n    return false;\n  }}\n}}\n"
        ),
    );
    let pom = app_pom_with_processor(&dir);
    let Some(f) = Fixture::new(&[
        ("app/pom.xml", &pom),
        ("app/src/main/java/p/Svc.java", "package p;\npublic @interface Svc {}\n"),
        ("app/src/main/java/p/A.java", "package p;\n@Svc public class A {}\n"),
        ("app/src/main/java/p/B.java", "package p;\n@Svc public class B {}\n"),
    ]) else {
        return;
    };
    let services = f.out("t.app/classes/META-INF/services/p.Api");
    f.steps_of_launch();
    assert_eq!(fs::read_to_string(&services).unwrap(), "p.A\np.B\n");
    f.write("app/src/main/java/p/A.java", "package p;\n@Svc public class A { int changed; }\n");
    assert_eq!(f.steps_of_launch(), ["javac app (main, 3 files)"]);
    assert_eq!(fs::read_to_string(&services).unwrap(), "p.A\np.B\n");
}

#[test]
fn a_processor_that_merges_its_previous_metadata_keeps_the_build_incremental() {
    let tmp = tempfile::tempdir().unwrap();
    if tools().is_none() {
        return;
    }
    // Like spring-boot-configuration-processor: one metadata file for every annotated class,
    // merged with the file the previous compilation wrote for the classes not compiled now.
    let dir = processor_dir(
        tmp.path(),
        &format!(
            "{PROCESSOR_IMPORTS}@SupportedAnnotationTypes(\"p.Svc\")\npublic class P extends AbstractProcessor {{\n  private final Set<String> names = new TreeSet<>();\n  private boolean read;\n  @Override public SourceVersion getSupportedSourceVersion() {{ return SourceVersion.latestSupported(); }}\n  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {{\n    String file = \"META-INF/spring-configuration-metadata.json\";\n    if (!read) {{\n      read = true;\n      try {{ for (String n : processingEnv.getFiler().getResource(StandardLocation.CLASS_OUTPUT, \"\", file).getCharContent(false).toString().split(\"\\n\")) if (!n.isEmpty()) names.add(n); }} catch (Exception ex) {{}}\n    }}\n    for (TypeElement a : annotations) for (Element e : env.getElementsAnnotatedWith(a)) names.add(((TypeElement) e).getQualifiedName().toString());\n    if (env.processingOver()) {{\n      try (Writer w = processingEnv.getFiler().createResource(StandardLocation.CLASS_OUTPUT, \"\", file).openWriter()) {{\n        for (String n : names) w.write(n + \"\\n\");\n      }} catch (Exception ex) {{ throw new RuntimeException(ex); }}\n    }}\n    return false;\n  }}\n}}\n"
        ),
    );
    let pom = app_pom_with_processor(&dir);
    let Some(f) = Fixture::new(&[
        ("app/pom.xml", &pom),
        ("app/src/main/java/p/Svc.java", "package p;\npublic @interface Svc {}\n"),
        ("app/src/main/java/p/A.java", "package p;\n@Svc public class A {}\n"),
        ("app/src/main/java/p/B.java", "package p;\n@Svc public class B {}\n"),
    ]) else {
        return;
    };
    let metadata = f.out("t.app/classes/META-INF/spring-configuration-metadata.json");
    f.steps_of_launch();
    assert_eq!(fs::read_to_string(&metadata).unwrap(), "p.A\np.B\n");
    f.write("app/src/main/java/p/A.java", "package p;\n@Svc public class A { void changed() {} }\n");
    assert_eq!(f.steps_of_launch(), ["javac app (main, 1 of 3 files)"]);
    assert_eq!(fs::read_to_string(&metadata).unwrap(), "p.A\np.B\n");
}

#[test]
fn a_resource_that_an_annotation_processor_writes_too_settles() {
    let tmp = tempfile::tempdir().unwrap();
    if tools().is_none() {
        return;
    }
    let dir = processor_dir(
        tmp.path(),
        &format!(
            "{PROCESSOR_IMPORTS}@SupportedAnnotationTypes(\"p.Svc\")\npublic class P extends AbstractProcessor {{\n  @Override public SourceVersion getSupportedSourceVersion() {{ return SourceVersion.latestSupported(); }}\n  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {{\n    if (env.processingOver())\n      try (Writer w = processingEnv.getFiler().createResource(StandardLocation.CLASS_OUTPUT, \"\", \"both.txt\").openWriter()) {{ w.write(\"processor\"); }} catch (Exception ex) {{ throw new RuntimeException(ex); }}\n    return false;\n  }}\n}}\n"
        ),
    );
    let Some(f) = Fixture::new(&[
        ("app/pom.xml", &app_pom_with_processor(&dir)),
        ("app/src/main/java/p/Svc.java", "package p;\npublic @interface Svc {}\n"),
        ("app/src/main/java/p/A.java", "package p;\n@Svc public class A {}\n"),
        ("app/src/main/resources/both.txt", "resource"),
        ("app/src/main/resources/other.txt", "1"),
    ]) else {
        return;
    };
    let both = f.out("t.app/classes/both.txt");
    f.steps_of_launch();
    assert_eq!(fs::read_to_string(&both).unwrap(), "processor");
    assert!(f.steps_of_launch().is_empty());

    f.write("app/src/main/resources/other.txt", "22");
    f.steps_of_launch();
    assert_eq!(fs::read_to_string(&both).unwrap(), "processor");
    assert!(f.steps_of_launch().is_empty());
}

#[test]
fn a_maven_build_waits_for_the_ides_java_build() {
    let tmp = tempfile::tempdir().unwrap();
    let plan = BuildPlan { system: BuildSystem::Maven, title: String::new(), steps: Vec::new() };
    let outputs = crate::compile::maven_outputs(tmp.path());
    let building = outputs.read().unwrap();
    // Cancelled as it reports that it waits.
    let cancel = CancellationToken::new();
    let waited = crate::compile::run(tmp.path(), &plan, &cancel, &|_| cancel.cancel());
    assert_eq!(waited.unwrap_err().kind, ErrorKind::Cancelled);
    drop(building);
    assert!(crate::compile::run(tmp.path(), &plan, &CancellationToken::new(), &|_| {}).unwrap().success);
}

fn assert_read_only_processor_output_is_not_tracked(resource: &str, contents: Option<&str>) {
    let tmp = tempfile::tempdir().unwrap();
    if tools().is_none() {
        return;
    }
    let must_exist = contents.is_some();
    let dir = processor_dir(
        tmp.path(),
        &format!(
            "{PROCESSOR_IMPORTS}@SupportedAnnotationTypes(\"p.Svc\")\npublic class P extends AbstractProcessor {{\n  @Override public SourceVersion getSupportedSourceVersion() {{ return SourceVersion.latestSupported(); }}\n  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {{\n    try {{ processingEnv.getFiler().getResource(StandardLocation.CLASS_OUTPUT, \"\", \"{resource}\").getCharContent(false); }} catch (Exception ex) {{ if ({must_exist}) throw new IllegalStateException(ex); }}\n    return false;\n  }}\n}}\n"
        ),
    );
    let pom = app_pom_with_processor(&dir);
    let mut files = vec![
        ("app/pom.xml", pom.as_str()),
        ("app/src/main/java/p/Svc.java", "package p;\npublic @interface Svc {}\n"),
        ("app/src/main/java/p/A.java", "package p;\n@Svc public class A {}\n"),
        ("app/src/main/java/p/B.java", "package p;\n@Svc public class B {}\n"),
    ];
    let resource_source = format!("app/src/main/resources/{resource}");
    if let Some(contents) = contents {
        files.push((&resource_source, contents));
    }
    let Some(f) = Fixture::new(&files) else { return };
    let output = f.out(&format!("t.app/classes/{resource}"));
    f.steps_of_launch();
    assert_eq!(fs::read_to_string(&output).ok().as_deref(), contents);
    f.write("app/src/main/java/p/A.java", "package p;\n@Svc public class A { void changed() {} }\n");
    assert_eq!(f.steps_of_launch(), ["javac app (main, 1 of 3 files)"]);

    if let Some(contents) = contents {
        f.write("app/src/main/java/p/A.java", "package p;\n@Svc public class A { void changed() { missing(); } }\n");
        let output_of_failure = f.launch(false);
        assert!(output_of_failure.failure.is_some(), "{:?}", output_of_failure.messages);
        assert_eq!(fs::read_to_string(&output).unwrap(), contents);
    }
}

#[test]
fn a_processors_read_of_an_output_it_never_writes_keeps_the_build_incremental() {
    let resource = "META-INF/services/p.Api";
    assert_read_only_processor_output_is_not_tracked(resource, None);
    assert_read_only_processor_output_is_not_tracked(resource, Some("p.A\n"));
}

#[test]
fn the_additional_spring_configuration_metadata_keeps_the_build_incremental() {
    assert_read_only_processor_output_is_not_tracked(
        "META-INF/additional-spring-configuration-metadata.json",
        Some("{\"properties\": []}\n"),
    );
}

#[test]
fn a_generated_source_follows_the_source_it_was_generated_from() {
    generated_source_follows_its_origin(&[]);
}

/// javac before 18 names no origin for a processor's files; the server's wrapped processors
/// do (#8573). `.mvn/jvm.config` turns them on for the JDK the test runs with.
#[test]
fn a_generated_source_follows_its_origin_through_the_servers_processor_wrapper() {
    generated_source_follows_its_origin(&[(".mvn/jvm.config", "-Dopenidea.javac.recordOrigins=true\n")]);
}

/// Hibernate before 5.4 names no element for `A_`, whose name tells it comes from `A` (#11263).
#[test]
fn hibernates_metamodel_follows_its_entity() {
    let recorded = (".mvn/jvm.config", "-Dopenidea.javac.recordOrigins=true\n");
    follows_its_origin("org.hibernate.jpamodelgen.JPAMetaModelEntityProcessor", "_", "", &[recorded]);
}

/// Like Hibernate's metamodel generator: `Address_` lists the fields or the getters of an
/// `@Embeddable`, whichever the entity that embeds it maps, but names `Address` as its only source.
const METAMODEL_PROCESSOR: &str = r#"package proc;
import java.io.Writer;
import java.util.*;
import javax.annotation.processing.*;
import javax.lang.model.SourceVersion;
import javax.lang.model.element.*;
import javax.persistence.*;

@SupportedAnnotationTypes("javax.persistence.*")
public class P extends AbstractProcessor {
  @Override public SourceVersion getSupportedSourceVersion() { return SourceVersion.latestSupported(); }
  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {
    for (Element e : env.getElementsAnnotatedWith(Entity.class)) write(e, fields(e));
    for (Element e : env.getElementsAnnotatedWith(Embeddable.class)) {
      boolean fields = false;
      for (Element user : env.getElementsAnnotatedWith(Entity.class))
        for (Element m : user.getEnclosedElements())
          if (m.getKind() == ElementKind.FIELD && m.asType().toString().equals(e.toString())) fields |= fields(user);
      write(e, fields);
    }
    return false;
  }
  private static boolean fields(Element entity) {
    for (Element m : entity.getEnclosedElements())
      if (m.getAnnotation(Id.class) != null) return m.getKind() == ElementKind.FIELD;
    return false;
  }
  private void write(Element e, boolean fields) {
    StringBuilder body = new StringBuilder();
    for (Element m : e.getEnclosedElements()) {
      String name = m.getSimpleName().toString();
      if (fields && m.getKind() == ElementKind.FIELD) body.append(" public static String " + name + ";");
      if (!fields && m.getKind() == ElementKind.METHOD && name.startsWith("get")) body.append(" public static String " + name.substring(3).toLowerCase() + ";");
    }
    try (Writer w = processingEnv.getFiler().createSourceFile(e + "_", e).openWriter()) {
      w.write("package p; @javax.persistence.metamodel.StaticMetamodel public class " + e.getSimpleName() + "_ {" + body + " }");
    } catch (Exception ex) { throw new RuntimeException(ex); }
  }
}
"#;

#[test]
fn an_embeddables_metamodel_follows_the_entities_that_embed_it() {
    let tmp = tempfile::tempdir().unwrap();
    if tools().is_none() {
        return;
    }
    let annotation = |package: &str, name: &str| {
        let source = format!(
            "package {package};\n@java.lang.annotation.Retention(java.lang.annotation.RetentionPolicy.RUNTIME)\npublic @interface {name} {{}}\n"
        );
        (format!("{}/{name}.java", package.replace('.', "/")), source)
    };
    let annotations = [
        annotation("javax.persistence", "Entity"),
        annotation("javax.persistence", "Embeddable"),
        annotation("javax.persistence", "Id"),
        annotation("javax.persistence.metamodel", "StaticMetamodel"),
    ];
    for (path, source) in &annotations {
        write(tmp.path(), &format!("processor/{path}"), source);
    }
    let dir = tmp.path().join("processor-classes");
    write(tmp.path(), "processor/proc/P.java", METAMODEL_PROCESSOR);
    let javac = PathBuf::from(std::env::var_os("JAVA_HOME").unwrap()).join("bin/javac");
    let mut compile = std::process::Command::new(javac);
    compile.arg("-d").arg(&dir).arg("-sourcepath").arg(tmp.path().join("processor"));
    assert!(compile.arg(tmp.path().join("processor/proc/P.java")).status().unwrap().success());

    let pom = app_pom_with_processor(&dir);
    let address = |line: &str| {
        format!(
            "package p;\nimport javax.persistence.*;\n@Embeddable public class Address {{ private String street; public String line() {{ return \"{line}\"; }} }}\n"
        )
    };
    let customer = |members: &str| {
        format!(
            "package p;\nimport javax.persistence.*;\n@Entity public class Customer {{ {members} Address address; }}\n"
        )
    };
    let mentions = "package p;\n/** Not an {@code @Embeddable}. */\npublic class Plain { Class<?> c = javax.persistence.Embeddable.class; }\n";
    let mut files: Vec<(String, String)> =
        annotations.iter().map(|(path, source)| (format!("app/src/main/java/{path}"), source.clone())).collect();
    files.extend(
        [
            ("app/pom.xml", pom.as_str()),
            ("app/src/main/java/p/Address.java", &address("1")),
            ("app/src/main/java/p/Customer.java", &customer("@Id Long id;")),
            ("app/src/main/java/p/Search.java", "package p;\nclass Search { String s = Address_.street; }\n"),
            ("app/src/main/java/p/Plain.java", mentions),
        ]
        .map(|(path, source)| (path.to_owned(), source.to_owned())),
    );
    let files: Vec<(&str, &str)> = files.iter().map(|(path, source)| (path.as_str(), source.as_str())).collect();
    let Some(f) = Fixture::new(&files) else {
        return;
    };
    let whole = ["javac app (main, 8 files)"];
    let written = |outputs: LaunchOutputs| -> Vec<String> {
        assert_eq!(outputs.failure, None, "{:?}", outputs.messages);
        let name = |p: &PathBuf| p.file_stem().unwrap().to_string_lossy().into_owned();
        outputs.written_classes.iter().map(name).collect()
    };
    f.launch(false);
    f.steps();

    // The module compiles whole, and only the class that differs is reported.
    f.write("app/src/main/java/p/Address.java", &address("2"));
    assert_eq!(written(f.launch(false)), ["Address"]);
    assert_eq!(f.steps(), whole);

    // Also after a build that failed.
    f.write(
        "app/src/main/java/p/Address.java",
        "package p;\n@javax.persistence.Embeddable class Address { int x = y; }\n",
    );
    assert!(f.launch(false).failure.is_some());
    f.write("app/src/main/java/p/Address.java", &address("3"));
    assert_eq!(written(f.launch(false)), ["Address"]);
    f.steps();

    // An entity that maps the same way, and a class that only mentions JPA, compile alone.
    f.write("app/src/main/java/p/Customer.java", &customer("@Id Long id; void changed() {}"));
    assert_eq!(f.steps_of_launch(), ["javac app (main, 1 of 8 files)"]);
    f.write("app/src/main/java/p/Plain.java", &mentions.replace("c =", "d ="));
    assert_eq!(f.steps_of_launch(), ["javac app (main, 1 of 8 files)"]);

    // Moving `@Id` to the getter makes `Address_` list getters.
    f.write("app/src/main/java/p/Search.java", "package p;\nclass Search {}\n");
    f.steps_of_launch();
    f.write("app/src/main/java/p/Customer.java", &customer("Long id; @Id public Long getId() { return id; }"));
    let reported = written(f.launch(false));
    assert!(reported.contains(&"Address_".to_owned()) && !reported.contains(&"Plain".to_owned()), "{reported:?}");
    assert_eq!(f.steps(), ["javac app (main, 1 of 8 files)", whole[0]]);
}

/// The server's own listing of the class path (javac 8 on Windows) finds what javac's does, in the
/// same order: folders, archives, and a class that two folders have.
#[test]
fn the_servers_class_path_listing_keeps_the_order_of_the_entries() {
    let Some(f) = Fixture::new(&[
        (".mvn/jvm.config", "-Dopenidea.javac.packageFolders=true\n"),
        (
            "lib/src/main/java/p/Same.java",
            "package p;\npublic class Same { public static int value() { return 1; } }\n",
        ),
        ("lib/src/main/java/p/q/OnlyLib.java", "package p.q;\npublic class OnlyLib {}\n"),
        (
            "app/src/main/java/p/Same.java",
            "package p;\npublic class Same { public static String value() { return \"\"; } }\n",
        ),
        (
            "app/src/test/java/r/UseTest.java",
            "package r;\nimport p.*;\nclass UseTest { String s = Same.value(); p.q.OnlyLib lib; }\n",
        ),
    ]) else {
        return;
    };
    f.launch(true);
    assert!(f.out("t.app/test-classes/r/UseTest.class").is_file(), "{}", f.build_states());

    // A package that a folder gets later is found, too.
    f.write("lib/src/main/java/later/New.java", "package later;\npublic class New {}\n");
    f.write("app/src/test/java/r/LaterTest.java", "package r;\nclass LaterTest { later.New n; }\n");
    f.launch(true);
    assert!(f.out("t.app/test-classes/r/LaterTest.class").is_file(), "{}", f.build_states());
}

/// The server's own listing with what goes beyond plain classes: sources a processor generates into
/// a package it also reads, a class that is gone, and an incremental build that has the module's own
/// classes on the class path while it writes them.
#[test]
fn the_servers_class_path_listing_sees_what_the_compilation_writes() {
    generated_source_follows_its_origin(&[(".mvn/jvm.config", "-Dopenidea.javac.packageFolders=true\n")]);

    let Some(f) = Fixture::new(&[
        (".mvn/jvm.config", "-Dopenidea.javac.packageFolders=true\n"),
        ("lib/src/main/java/p/Used.java", "package p;\npublic class Used { public static int v() { return 1; } }\n"),
        ("app/src/main/java/r/One.java", "package r;\npublic class One { int v = p.Used.v(); Two two; }\n"),
        ("app/src/main/java/r/Two.java", "package r;\npublic class Two {}\n"),
    ]) else {
        return;
    };
    f.launch(true);
    f.write(
        "app/src/main/java/r/One.java",
        "package r;\npublic class One { int v = p.Used.v(); Two two; Three three; }\n",
    );
    f.write("app/src/main/java/r/Three.java", "package r;\npublic class Three { Two two; }\n");
    f.launch(true);
    assert!(f.out("t.app/classes/r/Three.class").is_file(), "{}", f.build_states());

    fs::remove_file(f.root.join("lib/src/main/java/p/Used.java")).unwrap();
    let failed = f.launch(false);
    assert!(failed.failure.is_some(), "a removed class is not found any more: {:?}", failed.messages);
}

/// Lombok before 1.18.2 casts its environment to javac's own and otherwise generates nothing,
/// so the server's wrapper must leave it alone (#3971).
#[test]
fn the_servers_processor_wrapper_leaves_lombok_unwrapped() {
    let tmp = tempfile::tempdir().unwrap();
    if tools().is_none() {
        return;
    }
    let home = PathBuf::from(std::env::var_os("JAVA_HOME").unwrap());
    write(
        tmp.path(),
        "processor/lombok/P.java",
        &format!(
            "{}@SupportedAnnotationTypes(\"*\")\npublic class P extends AbstractProcessor {{\n  @Override public SourceVersion getSupportedSourceVersion() {{ return SourceVersion.latestSupported(); }}\n  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {{\n    if (!processingEnv.getClass().getName().endsWith(\".JavacProcessingEnvironment\")) processingEnv.getMessager().printMessage(javax.tools.Diagnostic.Kind.ERROR, \"wrapped: \" + processingEnv.getClass().getName());\n    return false;\n  }}\n}}\n",
            PROCESSOR_IMPORTS.replace("package proc;", "package lombok;")
        ),
    );
    let dir = tmp.path().join("processor-classes");
    let status = std::process::Command::new(home.join("bin/javac"))
        .arg("-d")
        .arg(&dir)
        .arg(tmp.path().join("processor/lombok/P.java"))
        .status()
        .unwrap();
    assert!(status.success());
    let pom = app_pom_with_processor(&dir).replace("proc.P", "lombok.P");
    let Some(f) = Fixture::new(&[
        ("app/pom.xml", &pom),
        ("app/src/main/java/p/A.java", "package p;\npublic class A {}\n"),
        (".mvn/jvm.config", "-Dopenidea.javac.recordOrigins=true\n"),
    ]) else {
        return;
    };
    f.steps_of_launch();
    assert!(f.out("t.app/classes/p/A.class").is_file(), "{}", f.build_states());
}

fn generated_source_follows_its_origin(extra: &[(&str, &str)]) {
    // Like MapStruct: one generated source per annotated class, naming it as the originating element.
    follows_its_origin("proc.P", "Impl", ", e", extra);
}

/// With `processor` generating a source named with `suffix` for each annotated class; `element` is the
/// originating element it passes.
fn follows_its_origin(processor: &str, suffix: &str, element: &str, extra: &[(&str, &str)]) {
    let tmp = tempfile::tempdir().unwrap();
    if tools().is_none() {
        return;
    }
    let dir = processor_dir(
        tmp.path(),
        &format!(
            "{PROCESSOR_IMPORTS}@SupportedAnnotationTypes(\"p.Svc\")\npublic class P extends AbstractProcessor {{\n  @Override public SourceVersion getSupportedSourceVersion() {{ return SourceVersion.latestSupported(); }}\n  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {{\n    for (TypeElement a : annotations) for (Element e : env.getElementsAnnotatedWith(a)) {{\n      String name = e.getSimpleName() + \"{suffix}\";\n      try (Writer w = processingEnv.getFiler().createSourceFile(\"p.\" + name{element}).openWriter()) {{\n        w.write(\"package p;\\npublic class \" + name + \" {{ \" + e.getSimpleName() + \" of; }}\\n\");\n      }} catch (Exception ex) {{ throw new RuntimeException(ex); }}\n    }}\n    return false;\n  }}\n}}\n"
        ),
    );
    if let Some((package, class)) = processor.rsplit_once('.').filter(|_| processor != "proc.P") {
        let source = format!(
            "package {package};\n@javax.annotation.processing.SupportedAnnotationTypes(\"p.Svc\")\npublic class {class} extends proc.P {{}}\n"
        );
        write(tmp.path(), &format!("{class}.java"), &source);
        let javac = PathBuf::from(std::env::var_os("JAVA_HOME").unwrap()).join("bin/javac");
        let mut compile = std::process::Command::new(javac);
        compile.arg("-proc:none").arg("-cp").arg(&dir).arg("-d").arg(&dir);
        assert!(compile.arg(tmp.path().join(format!("{class}.java"))).status().unwrap().success());
    }
    let pom = app_pom_with_processor(&dir).replace("<arg>proc.P</arg>", &format!("<arg>{processor}</arg>"));
    let files: Vec<(&str, &str)> = [
        ("app/pom.xml", pom.as_str()),
        ("app/src/main/java/p/Svc.java", "package p;\npublic @interface Svc {}\n"),
        ("app/src/main/java/p/A.java", "package p;\n@Svc public class A {}\n"),
        ("app/src/main/java/p/B.java", "package p;\n@Svc public class B {}\n"),
    ]
    .into_iter()
    .chain(extra.iter().copied())
    .collect();
    let Some(f) = Fixture::new(&files) else {
        return;
    };
    f.steps_of_launch();
    let [a_impl, b_impl] = ["A", "B"].map(|name| f.out(&format!("t.app/classes/p/{name}{suffix}.class")));
    assert!(a_impl.is_file() && b_impl.is_file());

    // A change to A compiles A alone, and regenerates AImpl with it.
    f.write("app/src/main/java/p/A.java", "package p;\n@Svc public class A { void changed() {} }\n");
    let steps = f.steps_of_launch();
    assert_eq!(steps, ["javac app (main, 1 of 3 files)"], "{}", f.build_states());
    assert!(a_impl.is_file());

    // Deleting A takes AImpl's source and class with it.
    fs::remove_file(f.root.join("app/src/main/java/p/A.java")).unwrap();
    f.steps_of_launch();
    assert!(!a_impl.exists());
    assert!(!f.out("t.app/classes/p/A.class").exists());
    assert!(b_impl.is_file());
}

#[test]
fn a_single_origin_output_follows_its_source() {
    single_origin_output_follows_its_source(&[]);
}

#[test]
fn a_single_origin_output_follows_its_source_through_the_servers_processor_wrapper() {
    single_origin_output_follows_its_source(&[(".mvn/jvm.config", "-Dopenidea.javac.recordOrigins=true\n")]);
}

fn single_origin_output_follows_its_source(extra: &[(&str, &str)]) {
    let tmp = tempfile::tempdir().unwrap();
    if tools().is_none() {
        return;
    }
    // One resource per annotated class, naming that class as the originating element.
    let dir = processor_dir(
        tmp.path(),
        &format!(
            "{PROCESSOR_IMPORTS}@SupportedAnnotationTypes(\"p.Svc\")\npublic class P extends AbstractProcessor {{\n  @Override public SourceVersion getSupportedSourceVersion() {{ return SourceVersion.latestSupported(); }}\n  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {{\n    for (TypeElement a : annotations) for (Element e : env.getElementsAnnotatedWith(a)) {{\n      String simple = e.getSimpleName().toString();\n      try (Writer w = processingEnv.getFiler().createResource(StandardLocation.CLASS_OUTPUT, \"\", \"META-INF/\" + simple + \".txt\", e).openWriter()) {{\n        w.write(\"from \" + simple);\n      }} catch (Exception ex) {{ throw new RuntimeException(ex); }}\n    }}\n    return false;\n  }}\n}}\n"
        ),
    );
    let pom = app_pom_with_processor(&dir);
    let files: Vec<(&str, &str)> = [
        ("app/pom.xml", pom.as_str()),
        ("app/src/main/java/p/Svc.java", "package p;\npublic @interface Svc {}\n"),
        ("app/src/main/java/p/A.java", "package p;\n@Svc public class A {}\n"),
        ("app/src/main/java/p/B.java", "package p;\n@Svc public class B {}\n"),
    ]
    .into_iter()
    .chain(extra.iter().copied())
    .collect();
    let Some(f) = Fixture::new(&files) else {
        return;
    };
    let a = f.out("t.app/classes/META-INF/A.txt");
    let b = f.out("t.app/classes/META-INF/B.txt");
    f.steps_of_launch();
    assert_eq!(fs::read_to_string(&a).unwrap(), "from A");
    assert_eq!(fs::read_to_string(&b).unwrap(), "from B");

    // A change compiles A alone and regenerates A's output.
    f.write("app/src/main/java/p/A.java", "package p;\n@Svc public class A { void changed() {} }\n");
    assert_eq!(f.steps_of_launch(), ["javac app (main, 1 of 3 files)"], "{}", f.build_states());
    assert_eq!(fs::read_to_string(&a).unwrap(), "from A");

    // A changed output is written again with its source.
    fs::write(&a, "changed outside").unwrap();
    assert_eq!(f.steps_of_launch(), ["javac app (main, 1 of 3 files)"], "{}", f.build_states());
    assert_eq!(fs::read_to_string(&a).unwrap(), "from A");

    // Deleting A removes its output; B's stays.
    fs::remove_file(f.root.join("app/src/main/java/p/A.java")).unwrap();
    f.steps_of_launch();
    assert!(!a.exists());
    assert_eq!(fs::read_to_string(&b).unwrap(), "from B");
}

#[test]
fn a_multi_origin_output_compiles_the_set_from_scratch() {
    let tmp = tempfile::tempdir().unwrap();
    if tools().is_none() {
        return;
    }
    // One resource for all annotated classes, naming all of them as originating elements.
    let dir = processor_dir(
        tmp.path(),
        &format!(
            "{PROCESSOR_IMPORTS}@SupportedAnnotationTypes(\"p.Svc\")\npublic class P extends AbstractProcessor {{\n  @Override public SourceVersion getSupportedSourceVersion() {{ return SourceVersion.latestSupported(); }}\n  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {{\n    for (TypeElement a : annotations) {{\n      Element[] elements = env.getElementsAnnotatedWith(a).toArray(new Element[0]);\n      if (elements.length == 0) continue;\n      try (Writer w = processingEnv.getFiler().createResource(StandardLocation.CLASS_OUTPUT, \"\", \"META-INF/multi.txt\", elements).openWriter()) {{\n        for (Element e : elements) w.write(e.getSimpleName() + \"\\n\");\n      }} catch (Exception ex) {{ throw new RuntimeException(ex); }}\n    }}\n    return false;\n  }}\n}}\n"
        ),
    );
    let Some(f) = Fixture::new(&[
        ("app/pom.xml", &app_pom_with_processor(&dir)),
        ("app/src/main/java/p/Svc.java", "package p;\npublic @interface Svc {}\n"),
        ("app/src/main/java/p/A.java", "package p;\n@Svc public class A {}\n"),
        ("app/src/main/java/p/B.java", "package p;\n@Svc public class B {}\n"),
    ]) else {
        return;
    };
    let multi = f.out("t.app/classes/META-INF/multi.txt");
    f.steps_of_launch();
    let before = fs::read_to_string(&multi).unwrap();
    assert!(before.contains("A") && before.contains("B"), "{before}");

    f.write("app/src/main/java/p/A.java", "package p;\n@Svc public class A { void changed() {} }\n");
    assert_eq!(f.steps_of_launch(), ["javac app (main, 3 files)"], "{}", f.build_states());
    let after = fs::read_to_string(&multi).unwrap();
    assert!(after.contains("A") && after.contains("B"), "{after}");
}

#[test]
fn a_new_annotated_class_that_takes_over_a_tracked_output_compiles_from_scratch() {
    output_origin_change_compiles_from_scratch(false);
}

#[test]
fn annotating_an_existing_class_that_takes_over_a_tracked_output_compiles_from_scratch() {
    output_origin_change_compiles_from_scratch(true);
}

fn output_origin_change_compiles_from_scratch(existing_b: bool) {
    let tmp = tempfile::tempdir().unwrap();
    if tools().is_none() {
        return;
    }
    // One resource for every annotated class of the compilation, naming all of them.
    let dir = processor_dir(
        tmp.path(),
        &format!(
            "{PROCESSOR_IMPORTS}@SupportedAnnotationTypes(\"p.Svc\")\npublic class P extends AbstractProcessor {{\n  @Override public SourceVersion getSupportedSourceVersion() {{ return SourceVersion.latestSupported(); }}\n  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {{\n    List<Element> found = new ArrayList<>();\n    for (TypeElement a : annotations) found.addAll(env.getElementsAnnotatedWith(a));\n    if (found.isEmpty()) return false;\n    try (Writer w = processingEnv.getFiler().createResource(StandardLocation.CLASS_OUTPUT, \"\", \"META-INF/multi.txt\", found.toArray(new Element[0])).openWriter()) {{\n      for (Element e : found) w.write(e.getSimpleName() + \"\\n\");\n    }} catch (Exception ex) {{ throw new RuntimeException(ex); }}\n    return false;\n  }}\n}}\n"
        ),
    );
    let pom = app_pom_with_processor(&dir);
    let mut files: Vec<(&str, &str)> = vec![
        ("app/pom.xml", pom.as_str()),
        ("app/src/main/java/p/Svc.java", "package p;\npublic @interface Svc {}\n"),
        ("app/src/main/java/p/A.java", "package p;\n@Svc public class A {}\n"),
    ];
    if existing_b {
        files.push(("app/src/main/java/p/B.java", "package p;\npublic class B {}\n"));
    }
    let Some(f) = Fixture::new(&files) else {
        return;
    };
    let multi = f.out("t.app/classes/META-INF/multi.txt");
    f.steps_of_launch();
    assert_eq!(fs::read_to_string(&multi).unwrap().trim(), "A");

    // Only B compiles incrementally, and the processor writes the same path from B alone: the
    // build must compile every source from scratch in this build, finding A and B.
    f.write("app/src/main/java/p/B.java", "package p;\n@Svc public class B {}\n");
    let steps = f.steps_of_launch();
    assert_eq!(steps.last().map(String::as_str), Some("javac app (main, 3 files)"), "{steps:?}\n{}", f.build_states());
    let text = fs::read_to_string(&multi).unwrap();
    assert!(text.contains('A') && text.contains('B'), "{text}");
}

/// A POM of `t:<artifact>:<version>` with `deps` (`artifact:version`) of group `t`.
fn standalone_pom(artifact: &str, version: &str, deps: &[&str]) -> String {
    let deps: String = deps
        .iter()
        .map(|d| {
            let (a, v) = d.split_once(':').unwrap();
            format!("<dependency><groupId>t</groupId><artifactId>{a}</artifactId><version>{v}</version></dependency>")
        })
        .collect();
    format!(
        "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>{artifact}</artifactId>\
         <version>{version}</version><properties><maven.compiler.release>11</maven.compiler.release>\
         <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>\
         <dependencies>{deps}</dependencies></project>"
    )
}

/// #9365: independent Maven projects linked side by side (no aggregator POM), each its own reactor,
/// with a private local repository in front of the user's (`maven.repo.local.tail`, Maven 3.9).
/// `installed` POMs are put into that repository first, built from `CORE_JAR` as their sources.
fn workspace(projects: &[(&str, String)], installed: &[String], files: &[(&str, &str)]) -> Option<Fixture> {
    let (home, mvn) = tools()?;
    let user_repo = dirs::home_dir()?.join(".m2/repository");
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    let repo = root.join(".repo");
    let options =
        [format!("-Dmaven.repo.local={}", repo.display()), format!("-Dmaven.repo.local.tail={}", user_repo.display())];
    for (i, pom) in installed.iter().enumerate() {
        let staging = root.join(".staging").join(i.to_string());
        write(&staging, "pom.xml", pom);
        write(&staging, "src/main/java/c/C.java", CORE_JAR);
        let status = std::process::Command::new(&mvn)
            .args(["-q", "-B", "install", "-DskipTests"])
            .args(&options)
            .current_dir(&staging)
            .env("JAVA_HOME", &home)
            .status()
            .unwrap();
        if !status.success() {
            eprintln!("skipped: mvn install failed (offline?)");
            return None;
        }
    }
    for (dir, pom) in projects {
        write(&root, &format!("{dir}/pom.xml"), pom);
    }
    for (rel, text) in files {
        write(&root, rel, text);
    }
    let cache = root.join(".cache");
    let settings = ide_core::settings::MavenSettings {
        linked_projects: projects.iter().map(|(dir, _)| format!("{dir}/pom.xml")).collect(),
        ..Default::default()
    };
    let mut model = crate::load_linked(&root, &cache, Some(repo), &settings, &Default::default(), &Default::default());
    for p in &mut model.maven.as_mut().unwrap().projects {
        p.command = mvn.to_string_lossy().into_owned();
        p.options.extend(options.iter().cloned());
        p.env.insert("JAVA_HOME".into(), home.to_string_lossy().into_owned());
    }
    Some(Fixture {
        _tmp: tmp,
        root,
        cache,
        model,
        key: "app",
        service: JavaBuildService::default(),
        events: StdMutex::default(),
    })
}

const CORE_JAR: &str = "package c;\npublic class C { public static String name() { return \"jar\"; } }\n";
const CORE_SRC: &str = "package c;\npublic class C { public static String name() { return \"workspace\"; } }\n";
const APP_SRC: &str =
    "package a;\npublic class A { public static void main(String[] args) { System.out.println(c.C.name()); } }\n";
const SOURCES: [(&str, &str); 2] = [("core/src/main/java/c/C.java", CORE_SRC), ("app/src/main/java/a/A.java", APP_SRC)];

/// Runs `a.A` on `classpath` with the JDK the fixture's Maven runs on, and returns what it printed.
fn run_app(classpath: &[PathBuf]) -> String {
    let (home, _) = tools().expect("the fixture needs JAVA_HOME and mvn");
    let java = home.join("bin/java");
    let out = std::process::Command::new(java)
        .arg("-cp")
        .arg(std::env::join_paths(classpath).unwrap())
        .arg("a.A")
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn is_installed_core(entry: &Path) -> bool {
    entry.to_string_lossy().contains(".repo")
        && entry.file_name().is_some_and(|n| n.to_string_lossy().starts_with("core-"))
}

#[test]
fn a_launch_runs_linked_workspace_projects_instead_of_their_installed_snapshots() {
    let core = standalone_pom("core", "1.0-SNAPSHOT", &[]);
    let projects = [("core", core.clone()), ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]))];
    // The SNAPSHOT is in the local repository too, built from older sources.
    let Some(f) = workspace(&projects, &[core], &SOURCES) else { return };
    let core_out = f.out("t.core/classes");
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    // The workspace project is built (it never was) and runs from its output, not the installed jar.
    assert!(core_out.join("c/C.class").is_file(), "{:?}", f.steps());
    assert!(built.class_paths.contains(&core_out), "{:?}", built.class_paths);
    assert!(!built.class_paths.iter().any(|p| is_installed_core(p)), "{:?}", built.class_paths);
    assert_eq!(run_app(&built.class_paths), "workspace");
    assert_eq!(f.java_build(&[]).recorded_launch(&f.root.join("app"), false, false), Some(built.class_paths));

    // Unchanged: nothing compiles. A body change compiles the workspace project alone.
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());
    f.write("core/src/main/java/c/C.java", &CORE_SRC.replace("workspace", "workspace 2"));
    assert_eq!(f.steps_of_launch(), ["javac core (main, 1 file)"]);
    assert_eq!(run_app(&f.launch(false).class_paths), "workspace 2");
    // An API change reaches the project that uses it, across the two builds.
    f.write("core/src/main/java/c/C.java", "package c;\npublic class C { public static void name() {} }\n");
    let failed = f.launch(false);
    assert!(failed.failure.as_deref().is_some_and(|e| e.contains("'void' type not allowed")), "{failed:?}");
    // A failure in the linked project and one in the project using it are both reported.
    f.write(
        "core/src/main/java/c/C.java",
        "package c;\npublic class C { public static void name() { int x = \"s\"; } }\n",
    );
    let failure = f.launch(false).failure.unwrap_or_default();
    assert!(failure.contains("C.java") && failure.contains("A.java"), "{failure}");
}

#[test]
fn a_launch_builds_a_linked_project_that_was_never_installed() {
    let projects = [
        ("core", standalone_pom("core", "1.0-SNAPSHOT", &[])),
        ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"])),
    ];
    let Some(f) = workspace(&projects, &[], &SOURCES) else { return };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert_eq!(run_app(&built.class_paths), "workspace");
}

/// #13601: the build state of a project linked from outside the root was written into the project.
#[test]
fn a_project_linked_from_outside_the_root_gets_no_build_state() {
    let cache = Path::new("cache");
    let base = cache.join("java-build");
    assert_eq!(model::reactor_dir(cache, ""), base.join("_root"));
    assert_eq!(model::reactor_dir(cache, "a/b"), base.join("a/b"));
    let elsewhere = tempfile::tempdir().unwrap();
    let core = ide_core::canonicalize(elsewhere.path()).unwrap().join("core").to_string_lossy().replace('\\', "/");
    let outside = [core.as_str(), "../core", "../other"].map(|dir| model::reactor_dir(cache, dir));
    for dir in &outside {
        assert_eq!(dir.parent(), Some(base.join("_linked").as_path()));
    }
    assert!(outside[0] != outside[1] && outside[1] != outside[2]);

    let projects = [
        (core.as_str(), standalone_pom("core", "1.0-SNAPSHOT", &[])),
        ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"])),
    ];
    let source = format!("{core}/src/main/java/c/C.java");
    let files = [(source.as_str(), CORE_SRC), SOURCES[1]];
    let Some(f) = workspace(&projects, &[], &files) else { return };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert_eq!(run_app(&built.class_paths), "workspace");
    let mut left: Vec<_> =
        fs::read_dir(&core).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    left.sort();
    assert_eq!(left, ["pom.xml", "src", "target"]);
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());
}

#[test]
fn a_launch_builds_a_chain_of_linked_projects_that_were_never_installed_once_each() {
    // Linked in the order that prepares `core` before the `helper` it uses.
    let projects = [
        ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"])),
        ("core", standalone_pom("core", "1.0-SNAPSHOT", &["helper:1"])),
        ("helper", standalone_pom("helper", "1", &[])),
    ];
    let files = [
        ("helper/src/main/java/helpers/Helper.java", HELPER_SRC),
        ("core/src/main/java/c/C.java", CORE_HELPER_SRC),
        ("app/src/main/java/a/A.java", APP_SRC),
    ];
    let Some(f) = workspace(&projects, &[], &files) else { return };
    f.steps();
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert_eq!(run_app(&built.class_paths), "helper dependency", "{:?}", built.class_paths);
    let steps = f.steps();
    assert_eq!(steps.iter().filter(|s| s.starts_with("javac helper")).count(), 1, "{steps:?}");

    // Building `core` alone prepares `app` again, which keeps the classpath it last built with.
    f.build(Target::Module(&f.root.join("core")));
    assert_eq!(f.java_build(&[]).recorded_launch(&f.root.join("app"), false, false), Some(built.class_paths));
}

#[test]
fn a_linked_project_whose_prepare_run_needs_another_linked_project_is_prepared_again() {
    // Maven itself resolves `core`'s dependencies while preparing it (`dependency:properties`),
    // so its first prepare run, before `helper` is prepared, fails.
    let core = standalone_pom("core", "1.0-SNAPSHOT", &["helper:1"]).replace(
        "</project>",
        "<build><plugins><plugin><artifactId>maven-dependency-plugin</artifactId><version>3.8.1</version>\
         <executions><execution><goals><goal>properties</goal></goals></execution></executions></plugin></plugins>\
         </build></project>",
    );
    let projects = [
        ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"])),
        ("core", core),
        ("helper", standalone_pom("helper", "1", &[])),
    ];
    let files = [
        ("helper/src/main/java/helpers/Helper.java", HELPER_SRC),
        ("core/src/main/java/c/C.java", CORE_HELPER_SRC),
        ("app/src/main/java/a/A.java", APP_SRC),
    ];
    let Some(f) = workspace(&projects, &[], &files) else { return };
    assert_eq!(launch_output(&f), "helper dependency");
}

#[test]
fn a_launch_keeps_the_jar_of_a_linked_project_that_skips_its_main_compile() {
    let core = standalone_pom("core", "1.0-SNAPSHOT", &[]);
    let linked = core.replace(
        "</project>",
        "<build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration>\
         <skipMain>true</skipMain></configuration></plugin></plugins></build></project>",
    );
    let projects = [("core", linked), ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]))];
    let Some(f) = workspace(&projects, &[core], &SOURCES) else { return };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert!(built.class_paths.iter().any(|p| is_installed_core(p)), "{:?}", built.class_paths);
    assert_eq!(run_app(&built.class_paths), "jar");
    assert!(
        built.messages.iter().any(|m| m.text == "core runs from its installed jar: its main compile is skipped"),
        "{:?}",
        built.messages
    );
}

#[test]
fn a_prepare_run_that_needs_a_linked_jar_as_an_archive_falls_back_to_the_installed_jar() {
    // `app` unpacks `core`'s jar while preparing: `core`'s classes folder is no archive.
    let core = standalone_pom("core", "1.0-SNAPSHOT", &[]);
    let app = standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]).replace(
        "</project>",
        "<build><plugins><plugin><artifactId>maven-dependency-plugin</artifactId><version>3.8.1</version>\
         <executions><execution><phase>generate-sources</phase><goals><goal>unpack</goal></goals><configuration>\
         <artifactItems><artifactItem><groupId>t</groupId><artifactId>core</artifactId><version>1.0-SNAPSHOT</version>\
         </artifactItem></artifactItems><outputDirectory>${project.build.directory}/unpacked</outputDirectory>\
         </configuration></execution></executions></plugin></plugins></build></project>",
    );
    let projects = [("core", core.clone()), ("app", app)];
    let Some(f) = workspace(&projects, &[core], &SOURCES) else { return };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert!(built.class_paths.iter().any(|p| is_installed_core(p)), "{:?}", built.class_paths);
    assert_eq!(run_app(&built.class_paths), "jar");
    // `app` doesn't use `core`'s outputs, so `core` is offered `app` once; after that, `app`'s
    // fallback model is reused, not prepared twice on every launch.
    f.launch(false);
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());
    // A launch that reuses that model still says why.
    f.events.lock().unwrap().clear();
    f.launch(false);
    let output = build_output_tail(&f.events.lock().unwrap());
    assert!(output.contains("prepared again with the linked projects' installed jars"), "{output}");
}

#[test]
fn a_launch_keeps_a_classifier_jar_of_a_linked_project() {
    for (kind, classifier) in [("jar", "extra"), ("test-jar", "integration-tests")] {
        let core = standalone_pom("core", "1.0-SNAPSHOT", &[]);
        let app = standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]).replace(
            "</dependency>",
            &format!("<type>{kind}</type><classifier>{classifier}</classifier></dependency>"),
        );
        let projects = [("core", core.clone()), ("app", app)];
        // The linked project has test output, but only the installed classifier jar supplies c.C.
        let mut files = SOURCES.to_vec();
        files.push(("core/src/test/java/c/T.java", "package c; public class T {}"));
        let Some(f) = workspace(&projects, &[core], &files) else { return };
        let installed = f.root.join(".repo/t/core/1.0-SNAPSHOT");
        let jar = format!("core-1.0-SNAPSHOT-{classifier}.jar");
        fs::copy(installed.join("core-1.0-SNAPSHOT.jar"), installed.join(&jar)).unwrap();
        let built = f.launch(false);
        assert_eq!(built.failure, None, "{kind}: {:?}", built.messages);
        assert!(built.class_paths.iter().any(|p| p.ends_with(&jar)), "{:?}", built.class_paths);
        assert_eq!(run_app(&built.class_paths), "jar");
    }
}

/// A processor generating `a.Gen` whose `TEXT` is the Java expression `text`.
fn generating_processor(text: &str) -> String {
    format!(
        "{PROCESSOR_IMPORTS}@SupportedAnnotationTypes(\"*\")\npublic class P extends AbstractProcessor {{\n  private boolean done;\n  @Override public SourceVersion getSupportedSourceVersion() {{ return SourceVersion.latestSupported(); }}\n  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {{\n    if (done) return false;\n    done = true;\n    try (Writer w = processingEnv.getFiler().createSourceFile(\"a.Gen\").openWriter()) {{\n      w.write(\"package a;\\npublic class Gen {{ public static final String TEXT = \\\"\" + ({text}) + \"\\\"; }}\\n\");\n    }} catch (Exception ex) {{ throw new RuntimeException(ex); }}\n    return false;\n  }}\n}}\n"
    )
}

const RESOURCE_TEXT: &str = "new java.util.Scanner(P.class.getResourceAsStream(\"/proc/text.txt\")).nextLine()";

/// Linked `proc` (never installed, `processor` as its source, `proc/text.txt` holding "first") and
/// `app` printing what it generates. `app` loads it from `annotationProcessorPaths` when
/// `processor_path`, else from its classpath, as a dependency.
fn processor_workspace(processor_path: bool, processor: &str) -> Option<Fixture> {
    let app = if processor_path {
        standalone_pom("app", "1", &[]).replace(
            "</project>",
            "<build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration>\
             <annotationProcessorPaths><path><groupId>t</groupId><artifactId>proc</artifactId><version>1</version>\
             </path></annotationProcessorPaths></configuration></plugin></plugins></build></project>",
        )
    } else {
        standalone_pom("app", "1", &["proc:1"])
    };
    // As processor projects do: their own service file names a class javac hasn't compiled yet.
    let proc = standalone_pom("proc", "1", &[])
        .replace("</properties>", "<maven.compiler.proc>none</maven.compiler.proc></properties>");
    let projects = [("proc", proc), ("app", app)];
    let files = [
        ("proc/src/main/java/proc/P.java", processor),
        ("proc/src/main/resources/proc/text.txt", "first\n"),
        ("proc/src/main/resources/META-INF/services/javax.annotation.processing.Processor", "proc.P\n"),
        (
            "app/src/main/java/a/A.java",
            "package a;\npublic class A { public static void main(String[] args) { System.out.println(Gen.TEXT); } }\n",
        ),
    ];
    workspace(&projects, &[], &files)
}

/// Builds the launch of `app`, which must succeed, and returns what it prints.
fn launch_output(f: &Fixture) -> String {
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    run_app(&built.class_paths)
}

#[test]
fn a_processor_can_compile_before_its_own_service_provider_exists() {
    let Some(f) = processor_workspace(false, &generating_processor("\"first\"")) else { return };
    // Let javac discover processors even while compiling the module that registers proc.P.
    f.write("proc/pom.xml", &standalone_pom("proc", "1", &[]));
    assert_eq!(launch_output(&f), "first");
}

#[test]
fn a_launch_builds_a_linked_processor_first_and_recompiles_its_users_when_it_changes() {
    let Some(f) = processor_workspace(true, &generating_processor("\"first\"")) else { return };
    assert_eq!(launch_output(&f), "first");
    // A body change of the processor: the project using it compiles again, with the new processor.
    f.write("proc/src/main/java/proc/P.java", &generating_processor("\"second\""));
    assert_eq!(launch_output(&f), "second");
}

#[test]
fn a_processor_on_the_classpath_recompiles_its_users_when_it_changes() {
    let Some(f) = processor_workspace(false, &generating_processor("\"first\"")) else { return };
    assert_eq!(launch_output(&f), "first");
    f.write("proc/src/main/java/proc/P.java", &generating_processor("\"second\""));
    assert_eq!(launch_output(&f), "second");
}

#[test]
fn a_processor_change_leaves_a_project_with_processing_off_alone() {
    let Some(f) = processor_workspace(true, &generating_processor("\"first\"")) else { return };
    // `app` keeps the processor path, with processing off.
    let pom = fs::read_to_string(f.root.join("app/pom.xml")).unwrap();
    f.write(
        "app/pom.xml",
        &pom.replace("</properties>", "<maven.compiler.proc>none</maven.compiler.proc></properties>"),
    );
    f.write("app/src/main/java/a/A.java", APP_SRC.replace("c.C.name()", "\"off\"").as_str());
    assert_eq!(launch_output(&f), "off");
    f.write("proc/src/main/java/proc/P.java", &generating_processor("\"second\""));
    f.steps();
    assert_eq!(launch_output(&f), "off");
    let steps = f.steps();
    assert!(!steps.iter().any(|s| s.starts_with("javac app")), "{steps:?}");
}

#[test]
fn a_processor_resource_change_recompiles_its_users() {
    let Some(f) = processor_workspace(true, &generating_processor(RESOURCE_TEXT)) else { return };
    assert_eq!(launch_output(&f), "first");
    f.write("proc/src/main/resources/proc/text.txt", "second\n");
    assert_eq!(launch_output(&f), "second");
}

#[test]
fn a_launch_keeps_the_installed_tests_jar_when_the_ide_does_not_build_the_tests() {
    keeps_the_installed_tests_jar(
        "</project>",
        "<build><plugins><plugin><artifactId>maven-resources-plugin</artifactId><executions><execution>\
         <id>test-sources</id><phase>generate-test-sources</phase><goals><goal>copy-resources</goal></goals>\
         <configuration><outputDirectory>${project.build.directory}/generated-test-sources/copied</outputDirectory>\
         <resources><resource><directory>src/test/templates</directory></resource></resources></configuration>\
         </execution></executions></plugin></plugins></build></project>",
    );
}

#[test]
fn a_launch_keeps_the_installed_tests_jar_when_test_compilation_is_skipped() {
    keeps_the_installed_tests_jar("</properties>", "<maven.test.skip>true</maven.test.skip></properties>");
}

/// `core`'s linked POM has `from` replaced with `to`, which keeps the IDE from building its
/// tests: its main classes come from the workspace, its tests jar stays installed.
fn keeps_the_installed_tests_jar(from: &str, to: &str) {
    let core = standalone_pom("core", "1.0-SNAPSHOT", &[]);
    let linked_core = core.replace(from, to);
    let app = standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]).replace(
        "<version>1.0-SNAPSHOT</version></dependency>",
        "<version>1.0-SNAPSHOT</version></dependency><dependency><groupId>t</groupId><artifactId>core</artifactId>\
         <version>1.0-SNAPSHOT</version><classifier>tests</classifier></dependency>",
    );
    let projects = [("core", linked_core), ("app", app)];
    let mut files = SOURCES.to_vec();
    files.push(("core/src/test/java/c/T.java", "package c;\npublic class T {}\n"));
    let Some(f) = workspace(&projects, &[core], &files) else { return };
    let installed = f.root.join(".repo/t/core/1.0-SNAPSHOT");
    fs::copy(installed.join("core-1.0-SNAPSHOT.jar"), installed.join("core-1.0-SNAPSHOT-tests.jar")).unwrap();
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert!(built.class_paths.iter().any(|p| p.ends_with("core-1.0-SNAPSHOT-tests.jar")), "{:?}", built.class_paths);
    assert!(built.class_paths.contains(&f.out("t.core/classes")));
    assert!(!built.class_paths.contains(&f.out("t.core/test-classes")));
}

#[test]
fn a_launch_keeps_the_jar_of_another_version_than_the_workspace_project() {
    let projects =
        [("core", standalone_pom("core", "2.0-SNAPSHOT", &[])), ("app", standalone_pom("app", "1", &["core:1.0"]))];
    let Some(f) = workspace(&projects, &[standalone_pom("core", "1.0", &[])], &SOURCES) else { return };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert!(built.class_paths.iter().any(|p| p.ends_with("t/core/1.0/core-1.0.jar")), "{:?}", built.class_paths);
    assert!(!model::output_root(&f.cache, "core").exists());
    assert_eq!(run_app(&built.class_paths), "jar");
}

/// Puts `t:helper:1` (`helpers.Helper.name()` returns "helper dependency") into the fixture's repository.
fn install_helper(f: &Fixture) {
    let helper = f.root.join(".repo/t/helper/1");
    f.write(".repo/t/helper/1/helper-1.pom", &standalone_pom("helper", "1", &[]));
    f.write(
        ".helper/Helper.java",
        "package helpers; public class Helper { public static String name() { return \"helper dependency\"; } }",
    );
    let (home, _) = tools().unwrap();
    let classes = f.root.join(".helper/classes");
    fs::create_dir_all(&classes).unwrap();
    let javac = std::process::Command::new(home.join("bin/javac"))
        .arg("-d")
        .arg(&classes)
        .arg(f.root.join(".helper/Helper.java"))
        .status();
    assert!(javac.unwrap().success());
    let jar = std::process::Command::new(home.join("bin/jar"))
        .arg("cf")
        .arg(helper.join("helper-1.jar"))
        .arg("-C")
        .arg(classes)
        .arg(".")
        .status();
    assert!(jar.unwrap().success());
}

const HELPER_SRC: &str =
    "package helpers; public class Helper { public static String name() { return \"helper dependency\"; } }";
const CORE_HELPER_SRC: &str =
    "package c; public class C { public static String name() { return helpers.Helper.name(); } }";

/// The launch runs with the classpath Maven resolves from the linked project's POM, and so does
/// a launch that doesn't build.
fn assert_runs_with_helper(f: &Fixture) {
    let built = f.launch(false);
    assert!(built.failure.is_none(), "{:?}", built.messages);
    assert_eq!(run_app(&built.class_paths), "helper dependency", "{:?}", built.class_paths);
    assert!(built.class_paths.iter().any(|p| p.ends_with("t/helper/1/helper-1.jar")), "{:?}", built.class_paths);
    assert!(!built.class_paths.iter().any(|p| is_installed_core(p)), "{:?}", built.class_paths);
    assert_eq!(f.java_build(&[]).recorded_launch(&f.root.join("app"), false, false), Some(built.class_paths));
}

#[test]
fn a_launch_resolves_a_dependency_the_linked_pom_adds_to_the_installed_one() {
    let core = standalone_pom("core", "1.0-SNAPSHOT", &[]);
    let projects = [("core", core.clone()), ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]))];
    let Some(f) = workspace(&projects, &[core], &SOURCES) else { return };
    assert_eq!(run_app(&f.launch(false).class_paths), "workspace");

    install_helper(&f);
    f.write("core/pom.xml", &standalone_pom("core", "1.0-SNAPSHOT", &["helper:1"]));
    f.write("core/src/main/java/c/C.java", CORE_HELPER_SRC);
    assert_runs_with_helper(&f);
}

#[test]
fn a_launch_resolves_a_dependency_of_a_profile_active_only_in_the_linked_reactor() {
    // The installed POM is the workspace POM, byte for byte; its profile is active only where
    // the linked project builds (`core/.mvn/maven.config`).
    let core = standalone_pom("core", "1.0-SNAPSHOT", &[]).replace(
        "</project>",
        "<profiles><profile><id>with-helper</id><dependencies><dependency><groupId>t</groupId>\
         <artifactId>helper</artifactId><version>1</version></dependency></dependencies></profile></profiles></project>",
    );
    let projects = [("core", core.clone()), ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]))];
    let files = [
        ("core/src/main/java/c/C.java", CORE_HELPER_SRC),
        ("core/.mvn/maven.config", "-Pwith-helper\n"),
        ("app/src/main/java/a/A.java", APP_SRC),
    ];
    let Some(f) = workspace(&projects, &[core], &files) else { return };
    install_helper(&f);
    assert_runs_with_helper(&f);
}

#[test]
fn a_launch_builds_a_workspace_project_of_another_reactor() {
    // `core` is a module of the `libs` aggregator; `app` stands alone beside it.
    let libs = "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>libs</artifactId>\
                <version>1</version><packaging>pom</packaging><modules><module>core</module></modules></project>";
    let core = standalone_pom("core", "1.0-SNAPSHOT", &[]);
    let projects = [("libs", libs.to_owned()), ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]))];
    let mut files = vec![("libs/core/pom.xml", core.as_str())];
    files.extend([("libs/core/src/main/java/c/C.java", CORE_SRC), ("app/src/main/java/a/A.java", APP_SRC)]);
    let Some(f) = workspace(&projects, std::slice::from_ref(&core), &files) else { return };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    let out = f.out("t.core/classes");
    assert!(built.class_paths.contains(&out), "{:?}", built.class_paths);
    assert_eq!(run_app(&built.class_paths), "workspace");
}

#[test]
fn a_launch_says_why_a_workspace_project_depending_on_it_keeps_its_jar() {
    // `core` and `app` each depend on the other's installed jar: `core`'s build would wait for
    // `app`'s, so `app` keeps its jar inside it, and says so.
    let core = standalone_pom("core", "1.0-SNAPSHOT", &["app:1"]);
    let projects = [("core", core.clone()), ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]))];
    let Some(f) = workspace(&projects, &[standalone_pom("app", "1", &[]), core], &SOURCES) else { return };
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert!(
        built.messages.iter().any(|m| m.text == "app runs from its installed jar: its build depends on this one"),
        "{:?}",
        built.messages
    );
    // The launch's output says it too.
    let output = build_output_tail(&f.events.lock().unwrap());
    assert!(output.contains("app runs from its installed jar: its build depends on this one"), "{output}");
    assert_eq!(run_app(&built.class_paths), "workspace");
}

#[test]
fn concurrent_launches_of_mutually_dependent_reactors_do_not_deadlock() {
    use std::sync::{Condvar, mpsc};
    use std::time::Duration;

    let core = standalone_pom("core", "1.0-SNAPSHOT", &["app:1"]);
    let projects = [("core", core.clone()), ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]))];
    let Some(f) = workspace(&projects, &[standalone_pom("app", "1", &[]), core], &SOURCES) else { return };
    f.write(".repo/t/app/1/app-1.pom", &projects[1].1);
    let fixture = Arc::new(f);
    let preparing = Arc::new((Mutex::new(0), Condvar::new()));
    let (send, receive) = mpsc::channel();
    let mut launches = Vec::new();
    for module in ["app", "core"] {
        let (fixture, preparing, send) = (fixture.clone(), preparing.clone(), send.clone());
        launches.push(std::thread::spawn(move || {
            let first_prepare = std::sync::atomic::AtomicBool::new(true);
            let on_event = |event| {
                if matches!(event, BuildEvent::Progress { ref message, .. } if message.starts_with("Generating sources"))
                    && first_prepare.swap(false, std::sync::atomic::Ordering::Relaxed)
                {
                    let (count, ready) = &*preparing;
                    let mut count = count.lock().unwrap();
                    *count += 1;
                    ready.notify_all();
                    // With per-reactor locks only, both launches already hold their first lock.
                    drop(ready.wait_timeout_while(count, Duration::from_secs(3), |n| *n < 2).unwrap());
                }
            };
            let module = fixture.root.join(module);
            let result = fixture.java_build(&[]).build_launch(
                &module, false, BuildKind::Build, &CancellationToken::new(), &on_event,
            );
            send.send(result).unwrap();
        }));
    }
    for _ in 0..launches.len() {
        // The launches run one after the other, and one alone can take a minute on a busy Windows runner.
        let result = receive.recv_timeout(Duration::from_secs(120)).expect("linked reactor launches deadlocked");
        let Built::Done(outputs) = result.unwrap() else { panic!("expected the IDE build to handle the reactor") };
        assert!(outputs.failure.is_none(), "{:?}", outputs.messages);
    }
    for launch in launches {
        launch.join().unwrap();
    }
}

#[test]
fn compile_dependencies_unlocks_independent_modules_in_parallel() {
    let project = |name: &str, cp: &[&str], proc_path: &[&str]| ProjectModel {
        group_id: "demo".into(),
        artifact_id: name.into(),
        dir: PathBuf::from(format!("/ws/{name}")),
        main: SourceSet {
            output: PathBuf::from(format!("/out/{name}/classes")),
            classpath: cp.iter().map(PathBuf::from).collect(),
            compiler: if proc_path.is_empty() {
                None
            } else {
                Some(CompilerConfig {
                    processor_path: Some(proc_path.iter().map(PathBuf::from).collect()),
                    ..Default::default()
                })
            },
            ..Default::default()
        },
        test: SourceSet {
            output: PathBuf::from(format!("/out/{name}/test-classes")),
            classpath: cp.iter().map(PathBuf::from).collect(),
            ..Default::default()
        },
        ..Default::default()
    };

    let base = project("base", &[], &[]);
    let proc_mod = project("proc", &[], &[]);
    let left = project("left", &["/out/base/classes"], &[]);
    let right = project("right", &["/out/base/classes"], &["/out/proc/classes"]);
    let app = project("app", &["/out/left/classes", "/out/right/classes"], &[]);

    let sets: Vec<(&ProjectModel, bool)> =
        vec![(&base, false), (&proc_mod, false), (&left, false), (&right, false), (&app, false), (&app, true)];
    let (remaining, dependents) = compile_dependencies(&sets);

    // base and proc have no upstream dependencies -> both start ready together.
    assert_eq!(remaining, vec![0, 0, 1, 2, 2, 3]);
    // Completing base unlocks left and decrements right; left and right do not depend on each other.
    assert_eq!(dependents[0], vec![2, 3]);
    assert_eq!(dependents[1], vec![3]);
    assert_eq!(dependents[2], vec![4, 5]);
    assert_eq!(dependents[3], vec![4, 5]);
    assert_eq!(dependents[4], vec![5]);
    assert!(dependents[5].is_empty());
}

#[test]
fn parallel_compilation_matches_sequential_outputs_byte_for_byte() {
    let Some(java_home) = std::env::var_os("JAVA_HOME").map(PathBuf::from).filter(|h| h.join("bin").is_dir()) else {
        eprintln!("skipped: needs JAVA_HOME");
        return;
    };

    let tmp = tempfile::tempdir().unwrap();
    // javac reports the classes it writes by their real path (`/private/var`, 8.3 names on Windows).
    let root = &ide_core::canonicalize(tmp.path()).unwrap();
    write(
        root,
        "base/src/main/java/demo/Base.java",
        "package demo; public class Base { @Deprecated public static int old() { return 1; } public static int v() { return 1; } }\n",
    );
    write(
        root,
        "util/src/main/java/demo/Util.java",
        "package demo; public class Util { @Deprecated public static int old() { return 2; } public static int u() { return 2; } }\n",
    );
    write(
        root,
        "left/src/main/java/demo/Left.java",
        "package demo; public class Left { public static int v() { return Base.old() + 10; } }\n",
    );
    write(
        root,
        "right/src/main/java/demo/Right.java",
        "package demo; public class Right { public static int v() { return Base.v() + Util.old() + 20; } }\n",
    );
    write(
        root,
        "extra/src/main/java/demo/Extra.java",
        "package demo; public class Extra { public static class Inner { public static int v() { return 30; } } }\n",
    );
    write(
        root,
        "app/src/main/java/demo/App.java",
        "package demo; public class App { public static int total() { return Left.v() + Right.v() + Extra.Inner.v(); } }\n",
    );
    write(
        root,
        "app/src/test/java/demo/AppTest.java",
        "package demo; public class AppTest { public static int check() { return App.total(); } }\n",
    );

    let run = |label: &str, workers: usize| {
        let out_root = root.join(format!("out-{label}"));
        let cache = root.join(format!("cache-{label}"));
        let state_dir = cache.join("state");
        fs::create_dir_all(&state_dir).unwrap();

        let make_project = |name: &str, deps: &[&str], with_test: bool| {
            let dir = root.join(name);
            let cp: Vec<PathBuf> = deps.iter().map(|d| out_root.join(d).join("classes")).collect();
            let compiler =
                Some(CompilerConfig { compiler_args: vec!["-Xlint:deprecation".into()], ..Default::default() });
            ProjectModel {
                group_id: "demo".into(),
                artifact_id: name.into(),
                dir: dir.clone(),
                main: SourceSet {
                    source_roots: vec![dir.join("src/main/java")],
                    output: out_root.join(name).join("classes"),
                    classpath: cp.clone(),
                    compiler: compiler.clone(),
                    ..Default::default()
                },
                test: SourceSet {
                    source_roots: if with_test { vec![dir.join("src/test/java")] } else { Vec::new() },
                    output: out_root.join(name).join("test-classes"),
                    classpath: cp,
                    compiler: if with_test { compiler } else { None },
                    ..Default::default()
                },
                ..Default::default()
            }
        };

        let base = make_project("base", &[], false);
        let util = make_project("util", &[], false);
        let left = make_project("left", &["base"], false);
        let right = make_project("right", &["base", "util"], false);
        let extra = make_project("extra", &[], false);
        let app = make_project("app", &["base", "util", "left", "right", "extra"], true);

        let projects: Vec<(&ProjectModel, bool)> = vec![
            (&base, false),
            (&util, false),
            (&left, false),
            (&right, false),
            (&extra, false),
            (&app, false),
            (&app, true),
        ];
        let mut outputs = HashMap::new();
        for &(project, test) in &projects {
            outputs.insert(project.set(test).output.clone(), state_path(&state_dir, project, test, "compile"));
        }

        let service = JavaBuildService::default();
        let build_model = BuildModel::default();
        let maven_project = maven::MavenProject::default();
        let jdk = |_release: Option<u32>| Some(java_home.clone());
        let build = JavaBuild {
            root,
            model: &build_model,
            cache: &cache,
            jar: Path::new(JAR),
            jar_version: "test",
            local_repo: None,
            ignored_maven_compile_goals: &[],
            javac_heap_mb: None,
            javac_vm_options: &[],
            service: &service,
            jdk: &jdk,
            fallback_encoding: None,
        };
        let force = BTreeSet::new();
        let cancel = CancellationToken::new();
        let mut messages = Vec::new();
        let mut compiled = Compiled::default();
        let failed = build
            .compile_projects_with_workers(
                Reactor::Maven(&maven_project),
                &state_dir,
                &projects,
                &outputs,
                &force,
                workers,
                &cancel,
                &|_| {},
                &mut messages,
                &mut compiled,
            )
            .unwrap();
        assert!(!failed, "{label} build failed: {messages:?}");

        let rel_written: Vec<PathBuf> =
            compiled.classes.iter().map(|p| p.strip_prefix(&out_root).unwrap().to_path_buf()).collect();
        let mut class_bytes: BTreeMap<PathBuf, Vec<u8>> = BTreeMap::new();
        fn collect(base: &Path, dir: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
            for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    collect(base, &path, out);
                } else if path.extension().is_some_and(|e| e == "class") {
                    let rel = path.strip_prefix(base).unwrap().to_path_buf();
                    out.insert(rel, fs::read(&path).unwrap());
                }
            }
        }
        collect(&out_root, &out_root, &mut class_bytes);
        let msg_summary: Vec<_> = messages.into_iter().map(|m| (m.severity, m.path, m.range, m.text)).collect();
        service.servers.shutdown();
        (rel_written, msg_summary, class_bytes)
    };

    let (seq_written, seq_msgs, seq_classes) = run("seq", 1);
    let (par_written, par_msgs, par_classes) = run("par", 4);

    assert_eq!(seq_classes.len(), 8, "expected 8 compiled .class files (including Extra$Inner)");
    assert_eq!(par_written, seq_written, "written_classes must match in order");
    assert_eq!(par_msgs, seq_msgs, "diagnostics must match in order");
    assert!(seq_msgs.len() >= 2, "expected deprecation warnings from both left and right: {seq_msgs:?}");
    assert_eq!(par_classes, seq_classes, "compiled .class files must be byte-for-byte identical");
}

#[test]
fn maven_build_without_declared_encoding_falls_back_to_project_encoding() {
    // Maven 3.10's super POM declares UTF-8; an empty property leaves the encoding undeclared.
    let stripped_pom = ROOT_POM.replace(
        "<project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>",
        "<project.build.sourceEncoding/>",
    );
    assert_ne!(ROOT_POM, stripped_pom);
    let Some(f) = Fixture::new(&[("pom.xml", &stripped_pom)]) else {
        return;
    };
    let (gbk_bytes, _, _) = encoding_rs::GBK.encode(
        "package app;\n// 中文注释\npublic class GbkOnly {\n    public static String msg() { return \"你好\"; }\n}\n",
    );
    let gbk_file = f.root.join("app/src/main/java/app/GbkOnly.java");
    fs::create_dir_all(gbk_file.parent().unwrap()).unwrap();
    fs::write(&gbk_file, gbk_bytes).unwrap();

    let target = Target::Launch { module: &f.root.join("app"), test: false, include_provided: false };
    let build_with = |fallback: Option<&str>| {
        let fallback_fn = |_: &Path| fallback.map(str::to_owned);
        let mut build = f.java_build(&[]);
        build.fallback_encoding = fallback.map(|_| &fallback_fn as FallbackEncoding<'_>);
        let on_event = |e: BuildEvent| f.events.lock().unwrap().push(e);
        match build.build(target, BuildKind::Build, &CancellationToken::new(), &on_event).unwrap() {
            Built::Done(outputs) => outputs,
            Built::Unsupported(reason) => panic!("unsupported: {reason}"),
        }
    };

    // With UTF-8 fallback, the GBK source fails to compile.
    let utf8_out = build_with(Some("UTF-8"));
    assert!(utf8_out.failure.is_some(), "expected UTF-8 build to reject GBK source");

    // Switching fallback to GBK invalidates the stamp and compiles cleanly.
    let gbk_out = build_with(Some("GBK"));
    assert_eq!(gbk_out.failure, None, "{:?}", gbk_out.messages);
    assert!(f.out("t.app/classes/app/GbkOnly.class").is_file());

    // Switching fallback back to UTF-8 invalidates the cached GBK build and fails again.
    let back_to_utf8 = build_with(Some("UTF-8"));
    assert!(back_to_utf8.failure.is_some(), "expected changing fallback back to UTF-8 to recompile and fail");
}

#[test]
fn relevant_maven_reactors_skips_unrelated_sibling_services() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let app_pom = standalone_pom("app", "1", &["core:1.0-SNAPSHOT", "ranged:[1.0,2.0)"])
        .replace(
            "<version>1.0-SNAPSHOT</version></dependency>",
            "<version>1.0-SNAPSHOT</version><exclusions><exclusion><groupId>t</groupId>\
             <artifactId>excluded-svc</artifactId></exclusion></exclusions></dependency>",
        )
        .replace(
            "</project>",
            "<build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration>\
             <annotationProcessorPaths><path><groupId>t</groupId><artifactId>proc</artifactId><version>1</version>\
             </path></annotationProcessorPaths></configuration></plugin></plugins></build></project>",
        );
    let core_pom = standalone_pom("core", "1.0-SNAPSHOT", &[]).replace(
        "</project>",
        "<profiles><profile><id>extra</id><dependencies><dependency><groupId>t</groupId>\
         <artifactId>helper</artifactId><version>1</version></dependency></dependencies></profile></profiles></project>",
    );
    let projects = [
        ("ap-center", standalone_pom("ap-center", "1", &[])),
        ("app", app_pom),
        ("canal-center", standalone_pom("canal-center", "1", &[])),
        ("core", core_pom),
        ("core-v2", standalone_pom("core", "2.0-SNAPSHOT", &[])),
        ("excluded-svc", standalone_pom("excluded-svc", "1", &[])),
        ("helper", standalone_pom("helper", "1", &[])),
        ("proc", standalone_pom("proc", "1", &[])),
        ("ranged", standalone_pom("ranged", "1.5", &[])),
    ];
    for (dir, pom) in &projects {
        write(root, &format!("{dir}/pom.xml"), pom);
    }
    let cache = root.join(".cache");
    let settings = ide_core::settings::MavenSettings {
        linked_projects: projects.iter().map(|(dir, _)| format!("{dir}/pom.xml")).collect(),
        ..Default::default()
    };
    let model = crate::load_linked(root, &cache, None, &settings, &Default::default(), &Default::default());
    let service = JavaBuildService::default();
    let jdk = |_: Option<u32>| None;
    let build = JavaBuild {
        root,
        model: &model,
        cache: &cache,
        jar: Path::new(JAR),
        jar_version: "test",
        local_repo: None,
        ignored_maven_compile_goals: &[],
        javac_heap_mb: None,
        javac_vm_options: &[],
        service: &service,
        jdk: &jdk,
        fallback_encoding: None,
    };
    let m = model.maven.as_ref().unwrap();
    let reactor_of = |dir: &str| Reactor::Maven(m.projects.iter().find(|p| p.dir == dir).unwrap());
    let mut nest = Nesting::default();
    let mut keys = |dir: &str| -> Vec<String> {
        build.relevant_maven_reactors(reactor_of(dir), &mut nest).into_iter().map(|r| r.key()).collect()
    };
    // `app` pulls in direct `core`, transitive `helper` (inside a profile), `proc`
    // (annotationProcessorPaths), and `ranged` (version range), while skipping unrelated
    // services (`ap-center`, `canal-center`), `<exclusion>` (`excluded-svc`), and mismatched
    // version `core-v2`.
    assert_eq!(keys("app"), vec!["core", "helper", "proc", "ranged"]);
    assert_eq!(keys("core"), vec!["helper"]);
    assert!(keys("ap-center").is_empty());
    assert!(keys("canal-center").is_empty());
}

/// Installs an external Maven artifact into `f`'s private `.repo` with its own sources (unlike
/// `workspace()`'s `installed` slice, which compiles `CORE_JAR` into every jar).
fn install_maven_artifact(f: &Fixture, dir_name: &str, pom: &str, files: &[(&str, &str)]) -> bool {
    let Some((home, mvn)) = tools() else { return false };
    let Some(user_repo) = dirs::home_dir().map(|h| h.join(".m2/repository")) else { return false };
    let staging = f.root.join(".staging").join(dir_name);
    write(&staging, "pom.xml", pom);
    for (rel, text) in files {
        write(&staging, rel, text);
    }
    let repo = f.root.join(".repo");
    let status = std::process::Command::new(&mvn)
        .args(["-q", "-B", "install", "-DskipTests"])
        .arg(format!("-Dmaven.repo.local={}", repo.display()))
        .arg(format!("-Dmaven.repo.local.tail={}", user_repo.display()))
        .current_dir(&staging)
        .env("JAVA_HOME", &home)
        .status()
        .unwrap();
    status.success()
}

#[test]
fn another_dependency_version_in_the_pom_recompiles_only_when_it_was_looked_into() {
    let used = main_class("import static u.U.*;", "f()");
    let app =
        |unused: &str, used: &str| standalone_pom("app", "1", &[&format!("unused:{unused}"), &format!("used:{used}")]);
    let Some(f) = workspace(&[("app", app("1", "1"))], &[], &[("app/src/main/java/a/A.java", &used)]) else { return };
    for version in ["1", "2"] {
        let class = |package: &str, name: &str| {
            format!("package {package};\npublic class {name} {{ public static int f() {{ return {version}; }} }}\n")
        };
        let (n, u) = (class("n", "N"), class("u", "U"));
        let install = |artifact: &str, file: &str, text: &str| {
            let dir = format!("{artifact}-{version}");
            install_maven_artifact(&f, &dir, &standalone_pom(artifact, version, &[]), &[(file, text)])
        };
        if !install("unused", "src/main/java/n/N.java", &n) || !install("used", "src/main/java/u/U.java", &u) {
            return;
        }
    }
    let javac = |f: &Fixture| f.steps_of_launch().into_iter().filter(|s| s.starts_with("javac")).collect::<Vec<_>>();
    assert_eq!(javac(&f), ["javac app (main, 1 file)"]);
    f.write("app/pom.xml", &app("2", "1"));
    assert_eq!(javac(&f), Vec::<String>::new());
    let class_paths = f.launch(false).class_paths;
    assert!(class_paths.iter().any(|p| p.ends_with("unused-2.jar")), "{class_paths:?}");
    // Back again, as switching branches does.
    f.write("app/pom.xml", &app("1", "1"));
    assert_eq!(javac(&f), Vec::<String>::new());
    f.write("app/pom.xml", &app("1", "2"));
    assert_eq!(javac(&f), ["javac app (main, 1 file)"]);
    assert_eq!(run_app(&f.launch(false).class_paths), "2");
}

#[test]
fn a_launch_does_not_prepare_unrelated_sibling_reactors() {
    let core = standalone_pom("core", "1.0-SNAPSHOT", &[]);
    let projects = [
        ("ap-center", standalone_pom("ap-center", "1", &[])),
        ("canal-center", standalone_pom("canal-center", "1", &[])),
        ("core", core.clone()),
        ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"])),
    ];
    let Some(mut f) = workspace(&projects, &[core], &SOURCES) else { return };
    f.steps();
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert_eq!(run_app(&built.class_paths), "workspace");
    let steps = f.steps();
    assert!(!steps.iter().any(|s| s.contains("ap-center") || s.contains("canal-center")), "{steps:?}");
    assert!(!model::reactor_dir(&f.cache, "ap-center").exists());
    assert!(!model::reactor_dir(&f.cache, "canal-center").exists());

    // A second launch with nothing changed hits the prepare cache immediately.
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());

    // A sync of a sibling has no effect, but a linked producer refreshes the consumer
    // even if its own effective POM did not change.
    let set_resolution = |f: &mut Fixture, dir: &str| {
        let projects = &mut f.model.maven.as_mut().unwrap().projects;
        projects.iter_mut().find(|p| p.dir == dir).unwrap().resolution = Some(1);
    };
    set_resolution(&mut f, "ap-center");
    assert!(f.steps_of_launch().is_empty());
    set_resolution(&mut f, "core");
    let steps = f.steps_of_launch();
    assert!(steps.iter().any(|s| s.contains("process-resources") && s.contains("(in app)")), "{steps:?}");
    assert!(f.steps_of_launch().is_empty());

    // Editing an unrelated sibling service must not invalidate `app`'s cached build.
    f.write("ap-center/pom.xml", &standalone_pom("ap-center", "2", &[]));
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());
}

#[test]
fn a_launch_discovers_transitive_workspace_reactor_through_installed_jar() {
    // `app` depends only on installed `middle:1` (outside the workspace), which transitively
    // depends on `core:1.0-SNAPSHOT` (a sibling reactor in the workspace).
    let core = standalone_pom("core", "1.0-SNAPSHOT", &[]);
    let middle = standalone_pom("middle", "1", &["core:1.0-SNAPSHOT"]);
    let projects = [("core", core.clone()), ("app", standalone_pom("app", "1", &["middle:1"]))];
    let Some(f) = workspace(&projects, &[core], &SOURCES) else { return };
    let middle_src = "package m;\npublic class M { public static String name() { return c.C.name(); } }\n";
    if !install_maven_artifact(&f, "middle", &middle, &[("src/main/java/m/M.java", middle_src)]) {
        return;
    }
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert_eq!(run_app(&built.class_paths), "workspace");
    let core_out = f.out("t.core/classes");
    assert!(built.class_paths.contains(&core_out), "{:?}", built.class_paths);
    assert!(!built.class_paths.iter().any(|p| is_installed_core(p)), "{:?}", built.class_paths);

    // Warm launch must keep the discovered reactor cached and run zero `mvn` / `javac` steps.
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());
}

#[test]
fn a_launch_discovers_transitive_workspace_reactor_through_linked_reactor_and_installed_jar() {
    // `app` -> `core` (workspace) -> `middle:1` (installed external jar) -> `leaf:1.0-SNAPSHOT` (workspace).
    let leaf = standalone_pom("leaf", "1.0-SNAPSHOT", &[]);
    let middle = standalone_pom("middle", "1", &["leaf:1.0-SNAPSHOT"]);
    let core = standalone_pom("core", "1.0-SNAPSHOT", &["middle:1"]);
    let projects =
        [("leaf", leaf.clone()), ("core", core), ("app", standalone_pom("app", "1", &["core:1.0-SNAPSHOT"]))];
    let files = [
        (
            "leaf/src/main/java/l/L.java",
            "package l;\npublic class L { public static String name() { return \"workspace\"; } }\n",
        ),
        (
            "core/src/main/java/c/C.java",
            "package c;\npublic class C { public static String name() { return l.L.name(); } }\n",
        ),
        ("app/src/main/java/a/A.java", APP_SRC),
    ];
    let Some(f) = workspace(&projects, &[], &files) else { return };
    let leaf_jar_src = "package l;\npublic class L { public static String name() { return \"jar\"; } }\n";
    let middle_src = "package m;\npublic class M { public static String name() { return l.L.name(); } }\n";
    if !install_maven_artifact(&f, "leaf", &leaf, &[("src/main/java/l/L.java", leaf_jar_src)]) {
        return;
    }
    if !install_maven_artifact(&f, "middle", &middle, &[("src/main/java/m/M.java", middle_src)]) {
        return;
    }
    let built = f.launch(false);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    assert_eq!(run_app(&built.class_paths), "workspace");
    let leaf_out = f.out("t.leaf/classes");
    assert!(built.class_paths.contains(&leaf_out), "{:?}", built.class_paths);
    assert!(
        !built.class_paths.iter().any(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("leaf-"))),
        "{:?}",
        built.class_paths
    );

    // Warm launch must run zero `mvn` / `javac` steps.
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());
}

#[test]
fn a_failed_prepare_run_says_why() {
    let pom = LIB_POM.replace(
        "</project>",
        "<build><plugins><plugin><groupId>no.such</groupId><artifactId>gone-plugin</artifactId><version>1</version>\
         <executions><execution><phase>generate-resources</phase><goals><goal>run</goal></goals></execution></executions>\
         </plugin></plugins></build></project>",
    );
    let Some(f) = Fixture::new(&[("lib/pom.xml", &pom)]) else { return };
    let app = f.root.join("app");
    let target = Target::Launch { module: &app, test: false, include_provided: false };
    let Ok(Built::Unsupported(reason)) = f.try_build(target, &[]) else { panic!("the build was prepared") };
    assert!(reason.starts_with("Maven could not prepare the build: ") && reason.contains("gone-plugin"), "{reason}");
}

#[test]
fn relevant_maven_reactors_ignores_non_import_dependency_management_but_keeps_bom_imports() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let platform_pom = standalone_pom("platform", "1", &[]).replace(
        "</project>",
        "<dependencyManagement><dependencies>\
         <dependency><groupId>t</groupId><artifactId>downstream-plugin</artifactId><version>1</version></dependency>\
         <dependency><groupId>t</groupId><artifactId>shared-bom</artifactId><version>1</version>\
         <type>pom</type><scope>import</scope></dependency>\
         </dependencies></dependencyManagement>\
         <distributionManagement><relocation><groupId>t</groupId><artifactId>relocated-svc</artifactId>\
         <version>1</version></relocation></distributionManagement></project>",
    );
    let projects = [
        ("app", standalone_pom("app", "1", &["platform:1"])),
        ("downstream-plugin", standalone_pom("downstream-plugin", "1", &["downstream-svc:1"])),
        ("downstream-svc", standalone_pom("downstream-svc", "1", &[])),
        ("platform", platform_pom),
        ("relocated-svc", standalone_pom("relocated-svc", "1", &[])),
        (
            "shared-bom",
            standalone_pom("shared-bom", "1", &[]).replace("</project>", "<packaging>pom</packaging></project>"),
        ),
    ];
    for (dir, pom) in &projects {
        write(root, &format!("{dir}/pom.xml"), pom);
    }
    let cache = root.join(".cache");
    let settings = ide_core::settings::MavenSettings {
        linked_projects: projects.iter().map(|(dir, _)| format!("{dir}/pom.xml")).collect(),
        ..Default::default()
    };
    let model = crate::load_linked(root, &cache, None, &settings, &Default::default(), &Default::default());
    let service = JavaBuildService::default();
    let jdk = |_: Option<u32>| None;
    let build = JavaBuild {
        root,
        model: &model,
        cache: &cache,
        jar: Path::new(JAR),
        jar_version: "test",
        local_repo: None,
        ignored_maven_compile_goals: &[],
        javac_heap_mb: None,
        javac_vm_options: &[],
        service: &service,
        jdk: &jdk,
        fallback_encoding: None,
    };
    let m = model.maven.as_ref().unwrap();
    let reactor_of = |dir: &str| Reactor::Maven(m.projects.iter().find(|p| p.dir == dir).unwrap());
    let mut nest = Nesting::default();
    let mut keys = |dir: &str| -> Vec<String> {
        build.relevant_maven_reactors(reactor_of(dir), &mut nest).into_iter().map(|r| r.key()).collect()
    };
    assert_eq!(keys("platform"), vec!["shared-bom"]);
    assert_eq!(keys("app"), vec!["platform", "shared-bom"]);
}

#[test]
fn order_maven_reactors_deps_first_orders_upstream_before_dependents() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let projects = [
        ("a-mid", standalone_pom("a-mid", "1", &["z-base:1"])),
        ("app", standalone_pom("app", "1", &["a-mid:1", "c1:1"])),
        ("c1", standalone_pom("c1", "1", &["c2:1", "z-base:1"])),
        ("c2", standalone_pom("c2", "1", &["c1:1", "z-base:1"])),
        ("z-base", standalone_pom("z-base", "1", &[])),
    ];
    for (dir, pom) in &projects {
        write(root, &format!("{dir}/pom.xml"), pom);
    }
    let cache = root.join(".cache");
    let settings = ide_core::settings::MavenSettings {
        linked_projects: projects.iter().map(|(dir, _)| format!("{dir}/pom.xml")).collect(),
        ..Default::default()
    };
    let model = crate::load_linked(root, &cache, None, &settings, &Default::default(), &Default::default());
    let service = JavaBuildService::default();
    let jdk = |_: Option<u32>| None;
    let build = JavaBuild {
        root,
        model: &model,
        cache: &cache,
        jar: Path::new(JAR),
        jar_version: "test",
        local_repo: None,
        ignored_maven_compile_goals: &[],
        javac_heap_mb: None,
        javac_vm_options: &[],
        service: &service,
        jdk: &jdk,
        fallback_encoding: None,
    };
    let m = model.maven.as_ref().unwrap();
    let reactor_of = |dir: &str| Reactor::Maven(m.projects.iter().find(|p| p.dir == dir).unwrap());
    let mut nest = Nesting::default();
    let relevant = build.relevant_maven_reactors(reactor_of("app"), &mut nest);
    let ordered: Vec<String> =
        build.order_maven_reactors_deps_first(relevant, &mut nest).into_iter().map(|r| r.key()).collect();
    let pos = |name: &str| ordered.iter().position(|k| k == name).unwrap();
    assert_eq!(ordered.len(), 4);
    assert_eq!(pos("z-base"), 0, "base reactor must prepare before dependents and cycles: {ordered:?}");
    assert!(pos("z-base") < pos("a-mid"), "{ordered:?}");
    assert!(pos("z-base") < pos("c1") && pos("z-base") < pos("c2"), "{ordered:?}");
}

/// A `core` reactor of `common` ← `x`, `y`, and an `app` of its own that uses `x` and `y`.
fn linked_modules() -> Option<Fixture> {
    let core = standalone_pom("core", "1", &[]).replace(
        "</project>",
        "<packaging>pom</packaging><modules><module>common</module><module>x</module><module>y</module></modules></project>",
    );
    let projects = [("core", core), ("app", standalone_pom("app", "1", &["x:1", "y:1"]))];
    let user = |name: &str| {
        let class = name.to_uppercase();
        format!("package {name};\npublic class {class} {{ public static String name() {{ return c.C.name(); }} }}\n")
    };
    workspace(
        &projects,
        &[],
        &[
            ("core/common/pom.xml", &standalone_pom("common", "1", &[])),
            ("core/x/pom.xml", &standalone_pom("x", "1", &["common:1"])),
            ("core/y/pom.xml", &standalone_pom("y", "1", &["common:1"])),
            ("core/common/src/main/java/c/C.java", CORE_SRC),
            ("core/x/src/main/java/x/X.java", &user("x")),
            ("core/y/src/main/java/y/Y.java", &user("y")),
            ("app/src/main/java/a/A.java", &main_class("", "x.X.name() + y.Y.name()")),
        ],
    )
}

#[test]
fn a_rebuild_builds_each_linked_module_once() {
    let Some(f) = linked_modules() else { return };
    f.steps_of_launch();
    for target in
        [Target::Launch { module: &f.root.join("app"), test: false, include_provided: false }, Target::Project]
    {
        f.steps();
        let on_event = |e: BuildEvent| f.events.lock().unwrap().push(e);
        let built = f.java_build(&[]).build(target, BuildKind::Rebuild, &CancellationToken::new(), &on_event);
        let Ok(Built::Done(built)) = built else { panic!("not built") };
        assert_eq!(built.failure, None, "{:?}", built.messages);
        let mut steps = f.steps();
        steps.retain(|s| s.starts_with("javac"));
        steps.sort();
        assert_eq!(steps, ["app", "common", "x", "y"].map(|m| format!("javac {m} (main, 1 file)")));
    }
    assert_eq!(f.steps_of_launch(), Vec::<String>::new());
}

#[test]
fn a_rebuilt_launch_prepares_each_linked_reactor_once() {
    let Some(f) = linked_modules() else { return };
    f.steps_of_launch();
    let on_event = |e: BuildEvent| f.events.lock().unwrap().push(e);
    let app = f.root.join("app");
    let target = Target::Launch { module: &app, test: false, include_provided: false };
    let built = f.java_build(&[]).build(target, BuildKind::Rebuild, &CancellationToken::new(), &on_event);
    let Ok(Built::Done(built)) = built else { panic!("not built") };
    assert_eq!(built.failure, None, "{:?}", built.messages);
    let steps = f.steps();
    assert_eq!(steps.iter().filter(|s| !s.starts_with("javac")).count(), 2, "{steps:?}");
    assert_eq!(run_app(&built.class_paths), "workspaceworkspace");
}

#[test]
fn a_change_in_a_shared_linked_module_reaches_every_user() {
    let Some(f) = linked_modules() else { return };
    f.steps_of_launch();
    let constant = |v: &str| {
        format!(
            "package c;\npublic class C {{ public static final String V = \"{v}\"; public static String name() {{ return V; }} }}\n"
        )
    };
    f.write("core/common/src/main/java/c/C.java", &constant("1"));
    f.write(
        "core/y/src/main/java/y/Y.java",
        "package y;\npublic class Y { public static String name() { return c.C.V; } }\n",
    );
    f.steps_of_launch();
    assert_eq!(run_app(&f.launch(false).class_paths), "11");
    f.write("core/common/src/main/java/c/C.java", &constant("22"));
    f.steps_of_launch();
    assert_eq!(run_app(&f.launch(false).class_paths), "2222");
}

#[test]
fn a_skipped_test_compiles_when_it_is_run_or_recompiled() {
    let pom = ROOT_POM.replacen("<properties>", "<properties><maven.test.skip>true</maven.test.skip>", 1);
    assert_ne!(pom, ROOT_POM);
    let Some(f) = Fixture::new(&[
        ("pom.xml", &pom),
        (
            "lib/src/main/java/l/L.java",
            "package l;\npublic class L { public static String name() { return \"l\"; } }\n",
        ),
        ("app/src/main/java/a/A.java", "package a;\npublic class A {}\n"),
        ("app/src/test/java/a/ATest.java", "package a;\npublic class ATest { String s = l.L.name(); }\n"),
        ("app/src/test/resources/case.txt", "one\n"),
        ("lib/src/test/java/l/Broken.java", "package l;\nclass Broken { Missing m; }\n"),
    ]) else {
        return;
    };
    // Ordinary builds follow the POM.
    assert_eq!(f.build(Target::Project).failure, None);
    let built = f.launch(true);
    assert_eq!(built.failure, None, "{:?}", built.messages);
    let output = built.class_paths.iter().find(|dir| dir.join("a/ATest.class").is_file()).expect("the test's classes");
    assert_eq!(fs::read_to_string(output.join("case.txt")).unwrap(), "one\n");
    // Nothing changed: nothing to do.
    f.steps();
    assert_eq!(f.launch(true).failure, None);
    assert_eq!(f.steps(), Vec::<String>::new());

    let class = output.join("a/ATest.class");
    fs::remove_file(&class).unwrap();
    assert_eq!(f.build(Target::File(&f.root.join("app/src/test/java/a/ATest.java"))).failure, None);
    assert!(class.is_file());
    assert_eq!(f.build(Target::Project).failure, None);
    assert!(class.is_file());
}

#[test]
fn republished_dependency_refreshes_the_launch_once() {
    let pom = |name, deps: &[&str]| standalone_pom(name, "1", deps);
    let installed = [pom("legacy", &[]), pom("shared", &[]), pom("bridge", &["legacy:1"])];
    let app = pom("app", &["shared:1", "bridge:1"]);
    let Some(mut f) = workspace(&[("app", app)], &installed, &[SOURCES[1]]) else { return };
    let p = &f.model.maven.as_ref().unwrap().projects[0];
    let options = crate::sync::SyncOptions {
        maven_command: Some(p.command.clone()),
        maven_options: p.options.clone(),
        env: p.env.clone(),
        maven_repo: Some(f.root.join(".repo")),
        maven_settings: ide_core::settings::MavenSettings {
            linked_projects: vec!["app/pom.xml".into()],
            ..Default::default()
        },
        ..Default::default()
    };
    let sync = |f: &mut Fixture| {
        crate::sync::sync_maven(&f.root, &f.cache, &options, &CancellationToken::new(), &|_| {}).unwrap();
        // Launch reloads the project from disk, including the last sync's resolution.
        f.model = crate::load_linked(
            &f.root,
            &f.cache,
            options.maven_repo.clone(),
            &options.maven_settings,
            &Default::default(),
            &Default::default(),
        );
        let m = f.model.maven.as_mut().unwrap();
        assert_eq!(m.sync_error, None);
        assert!(!m.stale);
        let app = &mut m.projects[0];
        assert!(app.resolution.is_some());
        app.command = options.maven_command.clone().unwrap();
        app.env = options.env.clone();
        app.options = options.maven_options.clone();
    };
    sync(&mut f);
    let old = |p: &PathBuf| p.ends_with("legacy-1.jar");
    let first = f.launch(false);
    assert_eq!(first.failure, None);
    assert!(first.class_paths.iter().any(old), "{:?}", first.class_paths);
    assert!(f.steps_of_launch().is_empty());
    // Same GAV and JAR, but the new POM depends on a library the app already has.
    f.write(".repo/t/bridge/1/bridge-1.pom", &pom("bridge", &["shared:1"]));
    sync(&mut f);
    let bridge =
        f.model.maven.as_ref().unwrap().projects[0].dependencies.iter().find(|d| d.artifact_id == "bridge").unwrap();
    assert!(bridge.children.iter().all(|d| !d.resolved()));
    assert!(bridge.children.iter().any(|d| d.artifact_id == "shared"));
    let next = f.launch(false);
    assert_eq!(next.failure, None);
    assert!(!next.class_paths.iter().any(old), "{:?}", next.class_paths);
    assert!(next.class_paths.iter().any(|p| p.ends_with("shared-1.jar")));
    let steps = f.steps();
    assert_eq!(steps.iter().filter(|s| s.contains("process-resources")).count(), 1, "{steps:?}");
    let dir = model::reactor_dir(&f.cache, "app");
    for name in ["prepare.json", "model.json"] {
        assert!(!std::fs::read_to_string(dir.join(name)).unwrap().contains("legacy-1.jar"));
    }
    sync(&mut f);
    f.service = JavaBuildService::default();
    assert!(f.steps_of_launch().is_empty());
    f.write(SOURCES[1].0, &APP_SRC.replace("c.C.name()", "42"));
    assert_eq!(f.steps_of_launch(), ["javac app (main, 1 file)"]);
    assert_eq!(run_app(&f.launch(false).class_paths), "42");

    // A failed sync cannot replace the last complete resolution with direct dependencies.
    let m = f.model.maven.as_mut().unwrap();
    let saved = m.projects[0].resolution;
    let mut broken = options.clone();
    broken.maven_options.push("invalid-lifecycle-phase".into());
    crate::sync::sync_maven(&f.root, &f.cache, &broken, &CancellationToken::new(), &|_| {}).unwrap();
    crate::sync::apply_maven_cache(&f.root, &f.cache, m);
    assert!(m.sync_error.is_some());
    assert_eq!(m.projects[0].resolution, saved);
    assert!(f.steps_of_launch().is_empty());
}
