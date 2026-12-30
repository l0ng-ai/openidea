use crate::common;

use ide_build::compile::BuildEvent;
use ide_core::RequestId;
use ide_host::{Host, ops};
use ide_run::BuildPolicy;
use ide_workspace::{SettingsStore, settings::SettingsScope};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

fn write(root: &Path, rel: &str, text: &str) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pom_launch_uses_dependency_classpath_without_a_java_project() {
    let has_jdk = std::env::var_os("JAVA_HOME").is_some_and(|h| Path::new(&h).join("bin").is_dir());
    if !has_jdk || ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path()).is_none() {
        eprintln!("skipped: needs JAVA_HOME and mvn");
        return;
    }
    for (jdtls, delegate) in [(false, false), (true, false), (true, true)] {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        let pom = include_str!("../../../ide-build/tests/fixtures/jbuild-maven/pom.xml")
            .replace("</modules>", "<module>assembly</module></modules>");
        write(&root, "pom.xml", &pom);
        write(&root, "lib/pom.xml", include_str!("../../../ide-build/tests/fixtures/jbuild-maven/lib/pom.xml"));
        write(&root, "app/pom.xml", include_str!("../../../ide-build/tests/fixtures/jbuild-maven/app/pom.xml"));
        write(
            &root,
            "assembly/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion>
            <parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent>
            <artifactId>assembly</artifactId><packaging>pom</packaging>
            <dependencies>
              <dependency><groupId>t</groupId><artifactId>app</artifactId><version>1</version><scope>runtime</scope></dependency>
              <dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>1.7.36</version></dependency>
            </dependencies></project>"#,
        );
        write(
            &root,
            "lib/src/main/java/l/L.java",
            "package l;\npublic class L { public static String name() { return \"lib\"; } }\n",
        );
        let main = "package a;\npublic class A { public static void main(String[] args) throws Exception { Class.forName(\"org.slf4j.Logger\"); System.out.println(l.L.name()); } }\n";
        write(&root, "app/src/main/java/a/A.java", main);
        let global = SettingsStore::load(&base.join("config"), None);
        for server in ["jdtls", "java-analyzer", "kmp-lsp"] {
            global
                .set(
                    SettingsScope::Global,
                    &format!("languageServers.{server}.enabled"),
                    serde_json::json!(server == "jdtls" && jdtls),
                )
                .unwrap();
        }
        global.set(SettingsScope::Global, "languages.java.maven.delegateBuild", serde_json::json!(delegate)).unwrap();
        global
            .set(
                SettingsScope::Global,
                "languageServers.jdtls.command",
                serde_json::json!(root.join("must-not-start-jdtls")),
            )
            .unwrap();
        let host = Host::new(common::host_config(&base));
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let module = root.join("assembly");
        assert_eq!(host.project("main").unwrap().lsp.java_served_by_jdtls(&module), jdtls);

        for policy in [BuildPolicy::Make, BuildPolicy::NoBuild, BuildPolicy::Rebuild] {
            if policy == BuildPolicy::NoBuild {
                write(&root, "app/src/main/java/a/A.java", "this must not be compiled");
            } else {
                write(&root, "app/src/main/java/a/A.java", main);
            }
            let events = Arc::new(Mutex::new(Vec::new()));
            let sink = events.clone();
            let info = ops::java::java_resolve_launch(
                &host,
                "main",
                module.clone(),
                false,
                policy,
                RequestId::next(),
                false,
                false,
                ops::Channel::new(move |event: BuildEvent| sink.lock().unwrap().push(event)),
            )
            .await
            .unwrap_or_else(|e| panic!("jdtls={jdtls}, delegate={delegate}, policy={policy:?}: {e:?}"));
            assert_eq!(info.build.is_some(), policy != BuildPolicy::NoBuild);
            assert!(info.class_paths.iter().any(|p| p.ends_with("slf4j-api-1.7.36.jar")), "{:?}", info.class_paths);
            assert!(!info.class_paths.iter().any(|p| p.contains("assembly/target/classes")), "{:?}", info.class_paths);
            let cp = std::env::join_paths(&info.class_paths).unwrap();
            let out = std::process::Command::new(info.java_exec.as_ref().expect("resolved Java executable"))
                .arg("-cp")
                .arg(cp)
                .arg("a.A")
                .output()
                .unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "lib");
            if policy == BuildPolicy::NoBuild {
                assert!(!events.lock().unwrap().iter().any(|e| matches!(e, BuildEvent::Step { .. })));
            }
        }
        host.shutdown().await;
    }
}

/// A Maven launch compiles with the IDE's Java build (javac, into Maven's own output
/// folders) and runs from them. Needs `mvn` and a JDK (`JAVA_HOME`), else it is skipped.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn maven_launch_compiles_with_the_ides_java_build() {
    let has_jdk = std::env::var_os("JAVA_HOME").is_some_and(|h| Path::new(&h).join("bin").is_dir());
    if !has_jdk || ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path()).is_none() {
        eprintln!("skipped: needs JAVA_HOME and mvn");
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    write(&root, "pom.xml", include_str!("../../../ide-build/tests/fixtures/jbuild-maven/pom.xml"));
    write(&root, "lib/pom.xml", include_str!("../../../ide-build/tests/fixtures/jbuild-maven/lib/pom.xml"));
    write(&root, "app/pom.xml", include_str!("../../../ide-build/tests/fixtures/jbuild-maven/app/pom.xml"));
    write(
        &root,
        "lib/src/main/java/l/L.java",
        "package l;\npublic class L { public static String name() { return \"lib\"; } }\n",
    );
    write(
        &root,
        "app/src/main/java/a/A.java",
        "package a;\npublic class A { public static void main(String[] args) { System.out.println(l.L.name()); } }\n",
    );
    // No language server: the build tool compiles the launch.
    let global = SettingsStore::load(&base.join("config"), None);
    for server in ["jdtls", "java-analyzer", "kmp-lsp"] {
        global
            .set(SettingsScope::Global, &format!("languageServers.{server}.enabled"), serde_json::json!(false))
            .unwrap();
    }
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();

    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let channel = ops::Channel::new(move |event: BuildEvent| sink.lock().unwrap().push(event));
    let info = ops::java::java_resolve_launch(
        &host,
        "main",
        root.join("app"),
        false,
        BuildPolicy::Make,
        RequestId::next(),
        false,
        false,
        channel,
    )
    .await
    .unwrap();
    let steps: Vec<String> = events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            BuildEvent::Step { command, .. } => Some(command.clone()),
            _ => None,
        })
        .collect();
    assert!(steps.iter().any(|s| s.starts_with("javac lib")), "{steps:?}");
    assert!(steps.iter().any(|s| s.starts_with("javac app")), "{steps:?}");
    assert!(!steps.iter().any(|s| s.contains("-am")), "{steps:?}");
    let first = Path::new(&info.class_paths[0]);
    assert_eq!(first, root.join("app/target/classes"), "{:?}", info.class_paths);
    assert!(first.join("a/A.class").is_file());
    assert!(info.class_paths.iter().any(|p| Path::new(p) == root.join("lib/target/classes")), "{:?}", info.class_paths);

    // Build › Build Project compiles with it too, and reports javac's errors.
    write(&root, "lib/src/main/java/l/L.java", "package l;\npublic class L { }\n");
    let built = ops::build::build_run(
        &host,
        "main",
        ide_build::compile::BuildKind::Build,
        None,
        None,
        RequestId::next(),
        Vec::new(),
        ops::Channel::new(|_: BuildEvent| {}),
    )
    .await
    .unwrap();
    assert_eq!(built.system, ide_build::compile::BuildSystem::Javac);
    assert!(!built.success);
    assert_eq!(built.errors, 1, "{:?}", built.messages);
    assert!(built.messages[0].path.as_deref().is_some_and(|p| p.ends_with("a/A.java")), "{:?}", built.messages);
    host.shutdown().await;
}

/// A module the IDE's Java build leaves to Maven for a `process-classes` goal (#11389): Maven runs
/// that phase, and a launch with nothing changed reuses the build instead of running Maven again,
/// also when the build itself writes a resource again.
/// Needs `mvn` and a JDK (`JAVA_HOME`), else it is skipped.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn maven_launch_runs_process_classes_and_reuses_an_unchanged_build() {
    let has_jdk = std::env::var_os("JAVA_HOME").is_some_and(|h| Path::new(&h).join("bin").is_dir());
    if !has_jdk || ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path()).is_none() {
        eprintln!("skipped: needs JAVA_HOME and mvn");
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    write(&root, "pom.xml", include_str!("../../../ide-build/tests/fixtures/jbuild-maven/pom.xml"));
    write(
        &root,
        "lib/pom.xml",
        r#"<project>
  <modelVersion>4.0.0</modelVersion>
  <parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent>
  <artifactId>lib</artifactId>
  <build><plugins><plugin>
    <groupId>org.apache.maven.plugins</groupId><artifactId>maven-antrun-plugin</artifactId><version>3.1.0</version>
    <executions><execution><id>mark</id><phase>process-classes</phase><goals><goal>run</goal></goals>
      <configuration><target><touch file="${project.build.outputDirectory}/marked.txt"/></target></configuration>
    </execution><execution><id>css</id><phase>generate-resources</phase><goals><goal>run</goal></goals>
      <configuration><target><echo file="${project.basedir}/src/main/resources/site.css" message="a {}"/></target></configuration>
    </execution></executions>
  </plugin></plugins></build>
</project>"#,
    );
    // The build writes it again with the same bytes, as a Sass plugin does (#12400).
    write(&root, "lib/src/main/resources/site.css", "a {}");
    write(&root, "app/pom.xml", include_str!("../../../ide-build/tests/fixtures/jbuild-maven/app/pom.xml"));
    write(
        &root,
        "lib/src/main/java/l/L.java",
        "package l;\npublic class L { public static String name() { return \"lib\"; } }\n",
    );
    write(
        &root,
        "app/src/main/java/a/A.java",
        "package a;\npublic class A { public static void main(String[] args) { System.out.println(l.L.name()); } }\n",
    );
    let global = SettingsStore::load(&base.join("config"), None);
    for server in ["jdtls", "java-analyzer", "kmp-lsp"] {
        global
            .set(SettingsScope::Global, &format!("languageServers.{server}.enabled"), serde_json::json!(false))
            .unwrap();
    }
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let launch = || async {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let channel = ops::Channel::new(move |event: BuildEvent| sink.lock().unwrap().push(event));
        let info = ops::java::java_resolve_launch(
            &host,
            "main",
            root.join("app"),
            false,
            BuildPolicy::Make,
            RequestId::next(),
            false,
            false,
            channel,
        )
        .await
        .unwrap();
        let maven: Vec<String> = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                BuildEvent::Step { command, .. } if command.contains(" -am ") => Some(command.clone()),
                _ => None,
            })
            .collect();
        (info, maven)
    };

    let (first, maven) = launch().await;
    assert!(maven.len() == 1 && maven[0].ends_with("-pl app -am process-classes"), "{maven:?}");
    assert!(root.join("lib/target/classes/marked.txt").is_file(), "the process-classes goal ran");
    let (again, maven) = launch().await;
    assert!(maven.is_empty(), "nothing changed: {maven:?}");
    assert_eq!(again.class_paths, first.class_paths);
    // A change builds again.
    write(
        &root,
        "lib/src/main/java/l/L.java",
        "package l;\npublic class L { public static String name() { return \"l\"; } }\n",
    );
    let (_, maven) = launch().await;
    assert_eq!(maven.len(), 1, "{maven:?}");
    // A resource deleted from the sources leaves the class folder too (#14287).
    let mapper = root.join("lib/src/main/resources/mapper/Old.xml");
    let copied = root.join("lib/target/classes/mapper/Old.xml");
    write(&root, "lib/src/main/resources/mapper/Old.xml", "<mapper/>");
    launch().await;
    assert!(copied.is_file());
    fs::remove_file(&mapper).unwrap();
    let (_, maven) = launch().await;
    assert!(maven.len() == 1 && maven[0].contains(" clean "), "{maven:?}");
    assert!(!copied.exists());
    let (_, maven) = launch().await;
    assert!(maven.is_empty(), "the clean build is reused: {maven:?}");
    host.shutdown().await;
}

/// With Settings › Gradle › Build and run using: IDE, a Gradle launch and Build Project compile
/// with the IDE's Java build too. Needs a JDK (`JAVA_HOME`) and Gradle (`OPENIDEA_TEST_GRADLE`).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gradle_launch_compiles_with_the_ides_java_build() {
    let has_jdk = std::env::var_os("JAVA_HOME").is_some_and(|h| Path::new(&h).join("bin").is_dir());
    let Some(gradle) = std::env::var_os("OPENIDEA_TEST_GRADLE").filter(|_| has_jdk) else {
        eprintln!("skipped: needs JAVA_HOME and OPENIDEA_TEST_GRADLE");
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    write(&root, "settings.gradle", "rootProject.name = 'root'\ninclude 'lib', 'app'\n");
    write(&root, "build.gradle", "subprojects {\n  apply plugin: 'java'\n  group = 't'\n}\n");
    write(&root, "lib/build.gradle", "");
    write(&root, "app/build.gradle", "dependencies { implementation project(':lib') }\n");
    write(&root, "gradlew", &format!("#!/bin/sh\nexec '{}' \"$@\"\n", Path::new(&gradle).display()));
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(root.join("gradlew"), fs::Permissions::from_mode(0o755)).unwrap();
    write(
        &root,
        "lib/src/main/java/l/L.java",
        "package l;\npublic class L { public static String name() { return \"lib\"; } }\n",
    );
    write(
        &root,
        "app/src/main/java/a/A.java",
        "package a;\npublic class A { public static void main(String[] args) { System.out.println(l.L.name()); } }\n",
    );
    let global = SettingsStore::load(&base.join("config"), None);
    for server in ["jdtls", "java-analyzer", "kmp-lsp"] {
        global
            .set(SettingsScope::Global, &format!("languageServers.{server}.enabled"), serde_json::json!(false))
            .unwrap();
    }
    global.set(SettingsScope::Global, "languages.java.gradle.runUsing", serde_json::json!("ide")).unwrap();
    let host = Host::new(common::host_config(&base));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();

    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let channel = ops::Channel::new(move |event: BuildEvent| sink.lock().unwrap().push(event));
    let info = ops::java::java_resolve_launch(
        &host,
        "main",
        root.join("app"),
        false,
        BuildPolicy::Make,
        RequestId::next(),
        false,
        false,
        channel,
    )
    .await
    .unwrap();
    let steps: Vec<String> = events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            BuildEvent::Step { command, .. } => Some(command.clone()),
            _ => None,
        })
        .collect();
    assert!(steps.iter().any(|s| s.contains("openideaBuildModel")), "{steps:?}");
    assert!(steps.iter().any(|s| s.starts_with("javac lib")), "{steps:?}");
    assert!(steps.iter().any(|s| s.starts_with("javac app")), "{steps:?}");
    let first = Path::new(&info.class_paths[0]);
    assert!(first.ends_with("out/t.app/classes"), "{:?}", info.class_paths);
    assert!(first.join("a/A.class").is_file());
    assert!(info.class_paths.iter().any(|p| Path::new(p).ends_with("out/t.lib/classes")), "{:?}", info.class_paths);
    assert!(!root.join("app/build/classes").exists());

    write(&root, "lib/src/main/java/l/L.java", "package l;\npublic class L { }\n");
    let built = ops::build::build_run(
        &host,
        "main",
        ide_build::compile::BuildKind::Build,
        None,
        None,
        RequestId::next(),
        Vec::new(),
        ops::Channel::new(|_: BuildEvent| {}),
    )
    .await
    .unwrap();
    assert_eq!(built.system, ide_build::compile::BuildSystem::Javac);
    assert_eq!(built.errors, 1, "{:?}", built.messages);
    assert!(built.messages[0].path.as_deref().is_some_and(|p| p.ends_with("a/A.java")), "{:?}", built.messages);
    // HotSwap finds the classes of every module there.
    for dir in ["out/t.app/classes", "out/t.lib/classes"] {
        assert!(built.output_dirs.iter().any(|p| Path::new(p).ends_with(dir)), "{:?}", built.output_dirs);
    }

    // A POM beside the Gradle build doesn't take over the module of a program that Gradle runs.
    write(
        &root,
        "lib/src/main/java/l/L.java",
        "package l;\npublic class L { public static String name() { return \"new\"; } }\n",
    );
    write(
        &root,
        "app/pom.xml",
        "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>app</artifactId><version>1</version></project>",
    );
    let info = ops::java::java_resolve_launch(
        &host,
        "main",
        root.join("app"),
        false,
        BuildPolicy::Make,
        RequestId::next(),
        false,
        true,
        ops::Channel::new(|_: BuildEvent| {}),
    )
    .await
    .unwrap();
    assert!(info.written_classes.iter().any(|p| Path::new(p).ends_with("out/t.lib/classes/l/L.class")), "{info:?}");
    host.shutdown().await;
}

/// Build Project keeps the warnings of a Maven project it leaves out as unchanged, until that
/// project is built again. Needs `mvn` and a JDK (`JAVA_HOME`), else it is skipped.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn build_project_keeps_the_warnings_of_projects_it_leaves_out() {
    let has_jdk = std::env::var_os("JAVA_HOME").is_some_and(|h| Path::new(&h).join("bin").is_dir());
    if !has_jdk || ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path()).is_none() {
        eprintln!("skipped: needs JAVA_HOME and mvn");
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    // `c` is linked from outside the opened folder.
    let dirs = [root.join("a"), root.join("b"), base.join("c")];
    let source = |name: &str, warnings: usize| {
        let dir = dirs.iter().find(|dir| dir.ends_with(name)).unwrap();
        let fields: String = (0..warnings).map(|i| format!("  Object o{i} = new Integer({i});\n")).collect();
        write(dir, &format!("src/main/java/{name}/C.java"), &format!("package {name};\nclass C {{\n{fields}}}\n"));
    };
    for (name, dir) in ["a", "b", "c"].iter().zip(&dirs) {
        write(
            dir,
            "pom.xml",
            &format!(
                "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>{name}</artifactId><version>1</version>
                <properties><maven.compiler.source>11</maven.compiler.source><maven.compiler.target>11</maven.compiler.target>
                <maven.compiler.showDeprecation>true</maven.compiler.showDeprecation>
                <maven.compiler.showWarnings>true</maven.compiler.showWarnings></properties></project>"
            ),
        );
        source(name, 1);
    }
    let global = SettingsStore::load(&base.join("config"), None);
    for server in ["jdtls", "java-analyzer", "kmp-lsp"] {
        global
            .set(SettingsScope::Global, &format!("languageServers.{server}.enabled"), serde_json::json!(false))
            .unwrap();
    }
    global.set(SettingsScope::Global, "languages.java.maven.delegateBuild", serde_json::json!(true)).unwrap();
    global
        .set(
            SettingsScope::Global,
            "languages.java.maven.linkedProjects",
            serde_json::json!(dirs.each_ref().map(|dir| dir.join("pom.xml"))),
        )
        .unwrap();
    let files = dirs.each_ref().map(|dir| dir.join("src/main/java").join(dir.file_name().unwrap()).join("C.java"));
    // The warnings Problems shows in each file.
    let shown = Arc::new(Mutex::new([0, 0, 0]));
    let (seen, watched) = (shown.clone(), files.clone());
    let sink = Arc::new(move |event: ide_core::IdeEvent| {
        if let ide_core::IdeEvent::Diagnostics { path, source, items } = event
            && source == "build"
            && let Some(i) = watched.iter().position(|file| *file == path.to_path_buf())
        {
            seen.lock().unwrap()[i] = items.len();
        }
    });
    let host =
        Host::new(ide_host::HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(&base) });
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    // Fixes `b` as soon as Maven runs.
    let fix_meanwhile = Arc::new(AtomicBool::new(false));
    // The frontend names the files of the previous result.
    let previous = Mutex::new(Vec::new());
    let build = |module: Option<usize>| {
        let (host, shown, previous) = (&host, &shown, &previous);
        let file = module.map(|i| dirs[i].clone());
        let (fix, b) = (fix_meanwhile.clone(), files[1].clone());
        let events = ops::Channel::new(move |e: BuildEvent| {
            if matches!(e, BuildEvent::Step { .. }) && fix.swap(false, Ordering::Relaxed) {
                fs::write(&b, "package b;\nclass C {}\n").unwrap();
            }
        });
        async move {
            let kind = ide_build::compile::BuildKind::Build;
            let clear = std::mem::take(&mut *previous.lock().unwrap());
            let built = ops::build::build_run(host, "main", kind, file, None, RequestId::next(), clear, events).await;
            let built = built.unwrap();
            assert!(built.success);
            *previous.lock().unwrap() = built.messages.into_iter().filter_map(|m| m.path.map(Into::into)).collect();
            *shown.lock().unwrap()
        }
    };
    assert_eq!(build(None).await, [1, 1, 1]);
    source("a", 2);
    assert_eq!(build(None).await, [2, 1, 1]);
    assert_eq!(build(None).await, [2, 1, 1], "nothing changed");
    source("b", 0);
    assert_eq!(build(None).await, [2, 0, 1]);
    source("b", 1);
    assert_eq!(build(None).await, [2, 1, 1]);
    source("a", 1);
    assert_eq!(build(None).await, [1, 1, 1]);
    source("b", 0);
    assert_eq!(build(Some(1)).await[1], 0, "Build Module");
    source("b", 1);
    assert_eq!(build(None).await[1], 1);
    source("a", 2);
    fix_meanwhile.store(true, Ordering::Relaxed);
    assert_eq!(build(None).await[..2], [2, 1]);
    assert_eq!(build(None).await[1], 0, "fixed while `a` was built");
    source("c", 2);
    assert_eq!(build(Some(2)).await[2], 2);
    assert_eq!(build(Some(2)).await[2], 2, "Build Module, nothing changed");
    source("c", 0);
    assert_eq!(build(None).await[2], 0);
    host.shutdown().await;
}
