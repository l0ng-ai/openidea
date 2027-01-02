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
        false,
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
        false,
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
            let built =
                ops::build::build_run(host, "main", kind, file, None, false, RequestId::next(), clear, events).await;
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

/// A folder of Maven projects and the Gradle build `g`, whose `gradlew` is a script.
#[cfg(unix)]
struct Mixed {
    base: std::path::PathBuf,
    root: std::path::PathBuf,
    host: Arc<Host>,
    /// Build problems shown, by the file's project.
    shown: Arc<Mutex<std::collections::BTreeMap<String, usize>>>,
    /// The frontend names the files of the previous result.
    previous: Mutex<Vec<std::path::PathBuf>>,
    _temp: tempfile::TempDir,
}

#[cfg(unix)]
struct MixedBuild {
    result: ide_core::IdeResult<ide_build::compile::BuildResult>,
    /// `javac <module>`, `mvn <folder>` and `gradlew`, without the IDE's own prepare runs.
    steps: Vec<String>,
}

#[cfg(unix)]
impl MixedBuild {
    #[track_caller]
    fn ok(&self) -> Vec<&str> {
        assert!(self.result.as_ref().is_ok_and(|r| r.success), "{:?}\n{:?}", self.result, self.steps);
        self.steps.iter().map(String::as_str).collect()
    }

    #[track_caller]
    fn failed(&self) -> Vec<&str> {
        assert!(self.result.as_ref().is_ok_and(|r| !r.success && r.errors == 1), "{:?}", self.result);
        self.steps.iter().map(String::as_str).collect()
    }
}

/// A goal that the IDE's Java build leaves to Maven.
#[cfg(unix)]
const LEFT_TO_MAVEN: &str = "<plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-antrun-plugin</artifactId><version>3.1.0</version>
    <executions><execution><phase>process-classes</phase><goals><goal>run</goal></goals>
    <configuration><target><touch file='${project.build.outputDirectory}/marked.txt'/></target></configuration>
    </execution></executions></plugin>";

#[cfg(unix)]
impl Mixed {
    /// `None` without `mvn` and a JDK (`JAVA_HOME`).
    fn new(projects: &[&str]) -> Option<Self> {
        let has_jdk = std::env::var_os("JAVA_HOME").is_some_and(|h| Path::new(&h).join("bin").is_dir());
        if !has_jdk || ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path()).is_none() {
            eprintln!("skipped: needs JAVA_HOME and mvn");
            return None;
        }
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        let global = SettingsStore::load(&base.join("config"), None);
        for server in ["jdtls", "java-analyzer", "kmp-lsp"] {
            let key = format!("languageServers.{server}.enabled");
            global.set(SettingsScope::Global, &key, serde_json::json!(false)).unwrap();
        }
        let shown: Arc<Mutex<std::collections::BTreeMap<String, usize>>> = Arc::default();
        let (seen, under) = (shown.clone(), root.clone());
        let sink = Arc::new(move |event: ide_core::IdeEvent| {
            if let ide_core::IdeEvent::Diagnostics { path, source, items } = event
                && source == "build"
                && let Ok(file) = path.to_path_buf().strip_prefix(&under)
            {
                let project = file.iter().next().unwrap().to_string_lossy().into_owned();
                seen.lock().unwrap().insert(project, items.len());
            }
        });
        let host = Arc::new(Host::new(ide_host::HostConfig {
            sink_for: Box::new(move |_| sink.clone()),
            ..common::host_config(&base)
        }));
        let mixed = Mixed { base, root, host, shown, previous: Mutex::default(), _temp: temp };
        for name in projects {
            mixed.pom(name, "", "");
            mixed.source(name, "");
        }
        mixed.write("g/settings.gradle", "rootProject.name = 'g'\n");
        mixed.write("g/build.gradle", "plugins { id 'java' }\n");
        mixed.write("g/src/main/java/g/C.java", "package g;\nclass C {}\n");
        // Reports what `g/report` says about `C.java`.
        mixed.gradlew(
            "[ -f report ] || exit 0\necho \"$PWD/src/main/java/g/C.java:2: $(cat report): reported\"\n[ \"$(cat report)\" != error ]\n",
        );
        Some(mixed)
    }

    fn open(&self) {
        self.host.trust.decide(&self.root, true, false).unwrap();
        self.host.open_project("main", &self.root).unwrap();
    }

    fn write(&self, rel: &str, text: &str) {
        write(&self.root, rel, text);
    }

    fn gradlew(&self, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        self.write("g/gradlew", &format!("#!/bin/sh\ncd \"$(dirname \"$0\")\" || exit 1\n{script}"));
        fs::set_permissions(self.root.join("g/gradlew"), fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn pom(&self, name: &str, uses: &str, plugins: &str) {
        let artifact = name.rsplit('/').next().unwrap();
        let uses = if uses.is_empty() {
            String::new()
        } else {
            format!("<dependency><groupId>t</groupId><artifactId>{uses}</artifactId><version>1</version></dependency>")
        };
        self.write(
            &format!("{name}/pom.xml"),
            &format!(
                "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>{artifact}</artifactId><version>1</version>
                <properties><maven.compiler.source>11</maven.compiler.source><maven.compiler.target>11</maven.compiler.target>
                <maven.compiler.showDeprecation>true</maven.compiler.showDeprecation>
                <maven.compiler.showWarnings>true</maven.compiler.showWarnings></properties>
                <dependencies>{uses}</dependencies><build><plugins>{plugins}</plugins></build></project>"
            ),
        );
    }

    /// Puts `name`'s jar where the Maven runs of `user` find it: a local repository of the test's own.
    fn install(&self, name: &str, user: &str) {
        let artifact = name.rsplit('/').next().unwrap();
        let repo = self.base.join("repo");
        let home = ide_core::process::host_var_os("HOME").unwrap();
        self.write(
            &format!("{user}/.mvn/maven.config"),
            &format!(
                "-Dmaven.repo.local={}\n-Dmaven.repo.local.tail={}\n",
                repo.display(),
                Path::new(&home).join(".m2/repository").display()
            ),
        );
        let installed = repo.join("t").join(artifact).join("1");
        fs::create_dir_all(&installed).unwrap();
        fs::copy(self.root.join(name).join("pom.xml"), installed.join(format!("{artifact}-1.pom"))).unwrap();
        let classes = self.base.join("classes");
        fs::create_dir_all(&classes).unwrap();
        let jdk = std::path::PathBuf::from(std::env::var_os("JAVA_HOME").unwrap()).join("bin");
        let run = |tool: &str, args: &[&std::ffi::OsStr]| {
            assert!(std::process::Command::new(jdk.join(tool)).args(args).status().unwrap().success());
        };
        let source = self.root.join(name).join(format!("src/main/java/{artifact}/C.java"));
        run("javac", &["--release".as_ref(), "11".as_ref(), "-d".as_ref(), classes.as_ref(), source.as_ref()]);
        let jar = installed.join(format!("{artifact}-1.jar"));
        run("jar", &["cf".as_ref(), jar.as_ref(), "-C".as_ref(), classes.as_ref(), ".".as_ref()]);
    }

    fn source(&self, name: &str, body: &str) {
        self.write(
            &format!("{name}/src/main/java/{name}/C.java"),
            &format!("package {name};\npublic class C {{ {body} }}\n"),
        );
    }

    fn set(&self, key: &str, value: serde_json::Value) {
        self.host.project("main").unwrap().settings.set(SettingsScope::Project, key, value).unwrap();
    }

    fn output(&self, rel: &str) -> std::path::PathBuf {
        self.root.join(rel)
    }

    /// Where the records of Maven's own builds are.
    fn maven_records(&self) -> std::path::PathBuf {
        let found = std::process::Command::new("find").arg(&self.base).args(["-path", "*/menu-build/modules"]).output();
        String::from_utf8(found.unwrap().stdout).unwrap().trim().into()
    }

    fn problems(&self, name: &str) -> usize {
        self.shown.lock().unwrap().get(name).copied().unwrap_or_default()
    }

    async fn build(&self, kind: ide_build::compile::BuildKind) -> MixedBuild {
        self.build_until(kind, None).await
    }

    /// Cancelled when the first step that starts with `cancel` does.
    async fn build_until(&self, kind: ide_build::compile::BuildKind, cancel: Option<&'static str>) -> MixedBuild {
        let request = RequestId::next();
        let steps = Arc::new(Mutex::new(Vec::new()));
        let (sink, host) = (steps.clone(), self.host.clone());
        let events = ops::Channel::new(move |e: BuildEvent| {
            let BuildEvent::Step { command, cwd } = e else { return };
            let mut words = command.split(' ');
            let folder = cwd.to_path_buf().file_name().unwrap().to_string_lossy().into_owned();
            let step = match words.next().unwrap() {
                // The IDE's Java build asks the build tools for the compiler configuration.
                _ if command.contains("openidea.build.") || command.contains("openideaBuildModel") => return,
                "javac" => format!("javac {}", words.next().unwrap()),
                "gradlew" => "gradlew".to_owned(),
                tool => format!("{tool} {folder}"),
            };
            if cancel.is_some_and(|c| step.starts_with(c)) {
                host.cancel_request(request);
            }
            sink.lock().unwrap().push(step);
        });
        let clear = std::mem::take(&mut *self.previous.lock().unwrap());
        let result = ops::build::build_run(&self.host, "main", kind, None, None, false, request, clear, events).await;
        if let Ok(built) = &result {
            *self.previous.lock().unwrap() =
                built.messages.iter().filter_map(|m| m.path.clone().map(Into::into)).collect();
        }
        let steps = steps.lock().unwrap().clone();
        MixedBuild { result, steps }
    }
}

/// Gradle builds its own project, first; the IDE's Java build the Maven ones, and is asked about them
/// every time. Problems stay until their file is built again.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn build_project_compiles_maven_projects_beside_a_gradle_build() {
    use ide_build::compile::BuildKind::{Artifacts, Build, Rebuild};
    let Some(p) = Mixed::new(&["a", "b"]) else { return };
    p.source("b", "Object o = new Integer(1);");
    p.write("b/src/main/java/b/Other.java", "package b;\nclass Other {}\n");
    p.open();
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac a", "javac b"]);
    assert!(p.output("a/target/classes/a/C.class").is_file());
    assert_eq!(p.problems("b"), 1);
    assert_eq!(p.build(Build).await.ok(), ["gradlew"], "nothing changed");
    // Removed outside the IDE, which only the IDE's Java build can tell.
    fs::remove_file(p.output("a/target/classes/a/C.class")).unwrap();
    p.write("b/src/main/java/b/Other.java", "package b;\nclass Other { int x; }\n");
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac a", "javac b"]);
    assert_eq!(p.problems("b"), 1, "the file wasn't compiled again");

    // Gradle fails: the Maven projects aren't built, as before.
    p.source("a", "broken");
    p.write("g/report", "error");
    assert_eq!(p.build(Build).await.failed(), ["gradlew"]);
    assert_eq!([p.problems("g"), p.problems("a"), p.problems("b")], [1, 0, 1]);
    // Gradle's error is fixed: its warning stays while a Maven project fails.
    p.write("g/report", "warning");
    assert_eq!(p.build(Build).await.failed(), ["gradlew", "javac a"]);
    assert_eq!([p.problems("g"), p.problems("a"), p.problems("b")], [1, 1, 1]);
    fs::remove_file(p.output("g/report")).unwrap();
    p.source("a", "");
    p.source("b", "");
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac a", "javac b"]);
    assert_eq!([p.problems("g"), p.problems("a"), p.problems("b")], [0, 0, 0]);
    // Cancelled between the two: only the first one's messages are out of date.
    p.source("a", "Object o = new Integer(1);");
    p.source("b", "Object o = new Integer(1);");
    p.build(Build).await.ok();
    p.source("a", "");
    p.source("b", "");
    assert!(p.build_until(Build, Some("javac b")).await.result.is_err());
    assert_eq!([p.problems("a"), p.problems("b")], [0, 1]);
    p.source("a", "Object o = new Integer(1);");
    assert!(p.build_until(Build, Some("javac b")).await.result.is_err());
    assert_eq!([p.problems("a"), p.problems("b")], [1, 1]);
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac b"]);
    assert_eq!([p.problems("a"), p.problems("b")], [1, 0]);
    p.source("a", "");
    // A file with a warning is taken out of the build.
    p.source("b", "Object o = new Integer(1);");
    p.build(Build).await.ok();
    assert_eq!(p.problems("b"), 1);
    p.pom(
        "b",
        "",
        "<plugin><artifactId>maven-compiler-plugin</artifactId>
        <configuration><excludes><exclude>b/C.java</exclude></excludes></configuration></plugin>",
    );
    p.build(Build).await.ok();
    assert_eq!(p.problems("b"), 0);
    // Also one that never compiled.
    p.write("b/src/main/java/b/Bad.java", "broken");
    p.pom("b", "", "");
    p.build(Build).await.failed();
    assert_eq!(p.problems("b"), 1);
    p.pom(
        "b",
        "",
        "<plugin><artifactId>maven-compiler-plugin</artifactId>
        <configuration><excludes><exclude>b/Bad.java</exclude></excludes></configuration></plugin>",
    );
    p.source("b", "");
    p.build(Build).await.ok();
    assert_eq!(p.problems("b"), 0);
    fs::remove_file(p.output("b/src/main/java/b/Bad.java")).unwrap();
    p.pom("b", "", "");

    assert_eq!(p.build(Rebuild).await.ok(), ["gradlew", "javac a", "javac b"]);
    assert_eq!(p.build(Artifacts).await.ok(), ["gradlew", "mvn a", "mvn b"]);
    p.host.shutdown().await;
}

/// Rebuild Project removes the classes first. Cancelled then, the next Build Project makes all of them.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn build_project_completes_a_cancelled_rebuild_beside_a_gradle_build() {
    use ide_build::compile::BuildKind::{Build, Rebuild};
    let Some(p) = Mixed::new(&["a"]) else { return };
    p.write("a/src/test/java/a/CTest.java", "package a;\nclass CTest { C c; }\n");
    p.open();
    // Maven's own build, and its record, come first.
    p.set("languages.java.maven.delegateBuild", serde_json::json!(true));
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "mvn a"]);
    p.set("languages.java.maven.delegateBuild", serde_json::json!(false));
    p.build(Build).await.ok();
    let classes = ["a/target/classes/a/C.class", "a/target/test-classes/a/CTest.class"].map(|c| p.output(c));
    assert!(classes.iter().all(|c| c.is_file()));
    let cancelled = p.build_until(Rebuild, Some("javac")).await;
    assert_eq!(cancelled.result.unwrap_err().kind, ide_core::error::ErrorKind::Cancelled);
    assert!(!classes[1].is_file(), "the rebuild was cancelled too early to remove it");
    p.build(Build).await.ok();
    assert!(classes.iter().all(|c| c.is_file()));
    p.host.shutdown().await;
}

/// Maven builds what the IDE's Java build can't, without the other projects. One that uses it gets the
/// installed jar from either.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_project_left_to_maven_does_not_take_the_others_along() {
    use ide_build::compile::BuildKind::{Build, Rebuild};
    let Some(p) = Mixed::new(&["a", "left", "uses", "z"]) else { return };
    p.pom("left", "", LEFT_TO_MAVEN);
    p.pom("uses", "left", "");
    p.source("uses", "left.C c;");
    p.install("left", "uses");
    p.open();

    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac a", "javac uses", "javac z", "mvn left"]);
    assert!(p.output("left/target/classes/marked.txt").is_file());
    assert_eq!(p.build(Build).await.ok(), ["gradlew"], "nothing changed");
    p.source("a", "int x;");
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac a"]);
    p.source("left", "int x;");
    p.source("z", "int x;");
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac z", "mvn left"]);
    p.source("uses", "left.C c; int x;");
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac uses"]);
    assert_eq!(p.build(Rebuild).await.ok(), ["gradlew", "javac a", "javac uses", "javac z", "mvn left"]);
    assert_eq!(p.build(Build).await.ok(), ["gradlew"], "nothing changed since");

    // The IDE's Java build can build it again.
    p.pom("left", "", "");
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac left", "javac uses"]);
    p.source("uses", "left.C c;");
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac uses"]);
    p.host.shutdown().await;
}

/// One that uses a module of a reactor Maven has to build is Maven's too: that reactor's outputs
/// have one writer.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_user_of_a_reactor_left_to_maven_is_left_to_maven() {
    use ide_build::compile::BuildKind::{Build, Rebuild};
    let Some(p) = Mixed::new(&["a", "app", "part", "uses"]) else { return };
    let part = p.root.join("part");
    for name in ["one", "two"] {
        p.pom(&format!("part/{name}"), "", if name == "two" { LEFT_TO_MAVEN } else { "" });
        p.write(
            &format!("part/{name}/src/main/java/{name}/C.java"),
            &format!("package {name};\npublic class C {{}}\n"),
        );
    }
    fs::remove_dir_all(part.join("src")).unwrap();
    p.write(
        "part/pom.xml",
        "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>part</artifactId><version>1</version>
        <packaging>pom</packaging><modules><module>one</module><module>two</module></modules></project>",
    );
    p.pom("uses", "one", "");
    p.source("uses", "one.C c;");
    p.install("part/one", "uses");
    // `app` comes first and uses it through an installed library, which only its prepare run finds out.
    p.pom("middle", "one", "");
    p.source("middle", "");
    p.install("middle", "app");
    fs::remove_dir_all(p.root.join("middle")).unwrap();
    p.pom("app", "middle", "");
    p.source("app", "middle.C c;");
    p.open();
    for _ in 0..2 {
        assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac a", "mvn app", "mvn part", "mvn uses"]);
        assert_eq!(p.build(Build).await.ok(), ["gradlew"], "nothing changed");
        p.source("a", "int x;");
        p.source("uses", "one.C c; int x;");
        p.source("app", "middle.C c; int x;");
        p.write("part/one/src/main/java/one/C.java", "package one;\npublic class C { int x; }\n");
    }

    // Starting one of its modules is the IDE's Java build's. Cancelled after it removed the classes,
    // Maven's record doesn't hold for that module.
    let test_class = p.output("part/one/target/test-classes/one/CTest.class");
    p.write("part/one/src/test/java/one/CTest.java", "package one;\nclass CTest { C c; }\n");
    let launch = async |policy: BuildPolicy, cancel: Option<&'static str>| {
        let (request, host) = (RequestId::next(), p.host.clone());
        let events = ops::Channel::new(move |e: BuildEvent| {
            if let (Some(tool), BuildEvent::Step { command, .. }) = (cancel, &e)
                && command.starts_with(tool)
                && !command.contains("openidea.build.")
            {
                host.cancel_request(request);
            }
        });
        let one = p.root.join("part/one");
        ops::java::java_resolve_launch(&p.host, "main", one, true, policy, request, false, false, events).await
    };
    launch(BuildPolicy::Make, None).await.unwrap();
    for kind in [Build, Rebuild] {
        p.build(kind).await.ok();
        assert!(test_class.is_file());
        launch(BuildPolicy::Rebuild, Some("javac")).await.unwrap_err();
        assert!(!test_class.is_file(), "the launch was cancelled too early to remove it");
        assert_eq!(p.build(Build).await.ok(), ["gradlew", "mvn part"]);
        assert!(test_class.is_file());
        launch(BuildPolicy::Make, None).await.unwrap();
    }

    // The record can't be changed, and the launch is cancelled when Maven takes over: no class of
    // Maven's is gone, one the IDE's Java build doesn't know or takes for a removed resource.
    let resource = p.output("part/one/src/main/resources/one/Extra.class");
    p.write("part/one/src/main/resources/one/Extra.class", "not a class");
    launch(BuildPolicy::Make, None).await.unwrap();
    fs::remove_file(&resource).unwrap();
    for name in ["Extra", "New"] {
        let class = p.output(&format!("part/one/target/classes/one/{name}.class"));
        let _ = fs::remove_file(&class);
        p.write(&format!("part/one/src/main/java/one/{name}.java"), &format!("package one;\nclass {name} {{}}\n"));
        p.build(Build).await.ok();
        assert!(class.is_file());
        let record = p.maven_records().join("part.json");
        let access = |mode| fs::set_permissions(&record, std::os::unix::fs::PermissionsExt::from_mode(mode)).unwrap();
        access(0o444);
        launch(BuildPolicy::Make, Some("mvn")).await.unwrap_err();
        access(0o644);
        p.build(Build).await.ok();
        assert!(class.is_file(), "{name}");
    }
    p.host.shutdown().await;
}

/// The IDE's Java build stops halfway through a reactor: Maven builds all of it, not only what changed
/// since its own last build.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_java_build_that_breaks_off_leaves_the_whole_reactor_to_maven() {
    use ide_build::compile::BuildKind::Build;
    let Some(p) = Mixed::new(&["part"]) else { return };
    fs::remove_dir_all(p.root.join("part/src")).unwrap();
    p.write(
        "part/pom.xml",
        "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>part</artifactId><version>1</version>
        <packaging>pom</packaging><modules><module>one</module><module>two</module></modules></project>",
    );
    for name in ["one", "two"] {
        p.pom(&format!("part/{name}"), "", if name == "two" { LEFT_TO_MAVEN } else { "" });
        p.write(&format!("part/{name}/src/main/java/{name}/C.java"), &format!("package {name};\nclass C {{}}\n"));
    }
    p.open();
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "mvn part"]);
    // It could build both now, but not write what it generates for `one`, after removing the classes.
    p.pom("part/two", "", "");
    let generated = p.maven_records().join("../../java-build/part/generated/t.one");
    let _ = fs::remove_dir_all(&generated);
    fs::create_dir_all(generated.parent().unwrap()).unwrap();
    fs::write(&generated, "").unwrap();
    assert_eq!(p.build(Build).await.ok().last(), Some(&"mvn part"));
    assert!(p.output("part/one/target/classes/one/C.class").is_file());
    p.host.shutdown().await;
}

/// What Maven built while builds were delegated to it doesn't answer for the IDE's Java build.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn build_project_asks_the_java_build_after_a_delegated_one() {
    use ide_build::compile::BuildKind::Build;
    let Some(p) = Mixed::new(&["a"]) else { return };
    let print = |text: &str| {
        p.source("a", &format!("public static void main(String[] a) {{ System.out.println(\"{text}\"); }}"));
    };
    let delegate = |on: bool| p.set("languages.java.maven.delegateBuild", serde_json::json!(on));
    let run = async || {
        let launch = ops::java::java_resolve_launch(
            &p.host,
            "main",
            p.root.join("a"),
            false,
            BuildPolicy::Make,
            RequestId::next(),
            false,
            false,
            ops::Channel::new(|_: BuildEvent| {}),
        );
        let info = launch.await.unwrap();
        let java = Path::new(&std::env::var_os("JAVA_HOME").unwrap()).join("bin/java");
        let out = std::process::Command::new(java).args(["-cp", &info.class_paths.join(":"), "a.C"]).output().unwrap();
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };
    print("one");
    p.open();
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac a"]);
    delegate(true);
    print("two");
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "mvn a"]);
    assert_eq!(p.build(Build).await.ok(), ["gradlew"], "Maven's record");
    delegate(false);
    // Only the IDE's Java build looks at the class itself.
    fs::remove_file(p.output("a/target/classes/a/C.class")).unwrap();
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac a"]);
    assert_eq!(run().await, "two");
    print("six");
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "javac a"]);
    print("two");
    p.build(Build).await.ok();
    delegate(true);
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "mvn a"], "the IDE's Java build wrote the classes last");
    delegate(false);
    assert_eq!(run().await, "two");

    // Maven's record can't be removed: Maven builds it, so that the record stays true.
    delegate(true);
    print("six");
    assert_eq!(p.build(Build).await.ok(), ["gradlew", "mvn a"]);
    delegate(false);
    let records = p.maven_records();
    let access = |mode| fs::set_permissions(&records, std::os::unix::fs::PermissionsExt::from_mode(mode)).unwrap();
    access(0o555);
    print("two");
    let built = p.build(Build).await;
    access(0o755);
    assert_eq!(built.ok(), ["gradlew", "mvn a"]);
    assert_eq!(run().await, "two");
    p.host.shutdown().await;
}

/// The IDE's Java build keeps the classes of an Eclipse project in its cache, where HotSwap must look
/// besides the folders of the build tools.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mixed_build_names_the_class_folders_outside_the_build_tools_own() {
    use ide_build::compile::BuildKind::Build;
    let Some(p) = Mixed::new(&["a", "b"]) else { return };
    p.open();
    let dirs = |built: MixedBuild| {
        built.ok();
        built.result.unwrap().output_dirs
    };
    assert_eq!(dirs(p.build(Build).await), Vec::<String>::new());
    p.write("a/.project", "<projectDescription/>");
    let dirs = dirs(p.build(Build).await);
    for dir in ["out/t.a/classes", "b/target/classes", "g/build/classes"] {
        assert!(dirs.iter().any(|d| Path::new(d).ends_with(dir)), "{dir}: {dirs:?}");
    }
    p.host.shutdown().await;
}

/// Each build tool goes by its own setting: Maven delegated, Gradle built by the IDE's Java build.
/// Needs Gradle too (`gradle`, or `OPENIDEA_TEST_GRADLE`).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_delegated_maven_project_beside_a_gradle_build_of_the_ides_java_build() {
    use ide_build::compile::BuildKind::{Build, Rebuild};
    let gradle = std::env::var_os("OPENIDEA_TEST_GRADLE")
        .map(Into::into)
        .or_else(|| ide_core::process::find_executable("gradle", &ide_core::tool_path::search_path()));
    let Some(gradle) = gradle else {
        eprintln!("skipped: needs Gradle (`gradle` or OPENIDEA_TEST_GRADLE)");
        return;
    };
    let Some(p) = Mixed::new(&["a"]) else { return };
    p.gradlew(&format!("exec '{}' \"$@\"\n", gradle.display()));
    p.open();
    p.set("languages.java.maven.delegateBuild", serde_json::json!(true));
    p.set("languages.java.gradle.runUsing", serde_json::json!("ide"));
    assert_eq!(p.build(Build).await.ok(), ["javac g", "mvn a"]);
    assert_eq!(p.build(Build).await.ok(), Vec::<&str>::new(), "nothing changed");
    p.source("g", "int x;");
    assert_eq!(p.build(Build).await.ok(), ["javac g"]);
    p.source("a", "int x;");
    assert_eq!(p.build(Build).await.ok(), ["mvn a"]);
    assert_eq!(p.build(Rebuild).await.ok(), ["javac g", "mvn a"]);
    // Tasks that aren't the Java plugin's are Gradle's to run.
    p.write("g/build.gradle", "['classes', 'testClasses'].each { tasks.register(it) }\n");
    assert_eq!(p.build(Build).await.ok(), ["gradlew"]);
    p.host.shutdown().await;
}

/// Stale `"build"` diagnostics emitted by the IDE's Java build must be cleared when a subsequent
/// `java_resolve_launch` compiles the fixed file cleanly (issue #15708) or when the Maven project
/// is reloaded, while untouched source sets (such as `src/test` during a main launch) keep theirs.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn launch_build_clears_stale_build_diagnostics_and_tracks_service_reports() {
    use ide_build::compile::BuildKind;
    let has_jdk = std::env::var_os("JAVA_HOME").is_some_and(|h| Path::new(&h).join("bin").is_dir());
    if !has_jdk || ide_core::process::find_executable("mvn", &ide_core::tool_path::search_path()).is_none() {
        eprintln!("skipped: needs JAVA_HOME and mvn");
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let root = base.join("project");
    write(
        &root,
        "pom.xml",
        "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>app</artifactId><version>1</version>
        <properties><maven.compiler.release>11</maven.compiler.release></properties></project>",
    );
    let broken_main = "package a;\nimport java.util.List;\npublic class App {\n    public static void main(String[] args) {\n        String id = null;\n        if (args.length > 0) {\n            id = args[0];\n        }\n        List.of(\"x\").stream().map(s -> {\n            if (id != null && id.equals(s)) { return s; }\n            return s;\n        }).count();\n    }\n}\n";
    let fixed_main = "package a;\nimport java.util.List;\npublic class App {\n    public static void main(String[] args) {\n        String id = args.length > 0 ? args[0] : null;\n        List.of(\"x\").stream().map(s -> {\n            if (id != null && id.equals(s)) { return s; }\n            return s;\n        }).count();\n        // comment shifted into the old error line\n    }\n}\n";
    let broken_test = "package a;\npublic class AppTest { int x = \"bad\"; }\n";
    let fixed_test = "package a;\npublic class AppTest { int x = 1; }\n";
    write(&root, "src/main/java/a/App.java", broken_main);
    write(&root, "src/test/java/a/AppTest.java", fixed_test);

    let global = SettingsStore::load(&base.join("config"), None);
    for server in ["jdtls", "java-analyzer", "kmp-lsp"] {
        global
            .set(SettingsScope::Global, &format!("languageServers.{server}.enabled"), serde_json::json!(false))
            .unwrap();
    }
    let main_file = root.join("src/main/java/a/App.java");
    let test_file = root.join("src/test/java/a/AppTest.java");
    let shown: Arc<Mutex<std::collections::HashMap<std::path::PathBuf, usize>>> = Arc::default();
    let seen = shown.clone();
    let sink = Arc::new(move |event: ide_core::IdeEvent| {
        if let ide_core::IdeEvent::Diagnostics { path, source, items } = event
            && source == "build"
        {
            seen.lock().unwrap().insert(path.to_path_buf(), items.len());
        }
    });
    let host =
        Host::new(ide_host::HostConfig { sink_for: Box::new(move |_| sink.clone()), ..common::host_config(&base) });
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let count = |path: &Path| shown.lock().unwrap().get(path).copied().unwrap_or_default();

    // 1. Build Project fails on App.java and publishes "build" diagnostics.
    let built = ops::build::build_run(
        &host,
        "main",
        BuildKind::Build,
        None,
        None,
        false,
        RequestId::next(),
        vec![],
        ops::Channel::new(|_: BuildEvent| {}),
    )
    .await
    .unwrap();
    assert!(!built.success);
    assert!(count(&main_file) > 0, "expected build diagnostics on App.java");

    // 2. External edit fixes App.java and shifts lines; running the app compiles cleanly and clears them.
    write(&root, "src/main/java/a/App.java", fixed_main);
    let info = ops::java::java_resolve_launch(
        &host,
        "main",
        root.clone(),
        false,
        BuildPolicy::Automatic,
        RequestId::next(),
        false,
        false,
        ops::Channel::new(|_: BuildEvent| {}),
    )
    .await
    .unwrap();
    assert_eq!(info.build, Some(ide_lsp::jdtls::JavaBuildStatus::Succeeded));
    assert_eq!(count(&main_file), 0, "launch build must clear stale build diagnostics on compiled files");

    // 3. A test-source error survives NoBuild and main-only launch, then clears on a test launch.
    write(&root, "src/test/java/a/AppTest.java", broken_test);
    let built = ops::build::build_run(
        &host,
        "main",
        BuildKind::Build,
        None,
        None,
        false,
        RequestId::next(),
        vec![],
        ops::Channel::new(|_: BuildEvent| {}),
    )
    .await
    .unwrap();
    assert!(!built.success);
    assert!(count(&test_file) > 0);
    ops::java::java_resolve_launch(
        &host,
        "main",
        root.clone(),
        false,
        BuildPolicy::NoBuild,
        RequestId::next(),
        false,
        false,
        ops::Channel::new(|_: BuildEvent| {}),
    )
    .await
    .unwrap();
    assert!(count(&test_file) > 0, "NoBuild must not clear build diagnostics");
    ops::java::java_resolve_launch(
        &host,
        "main",
        root.clone(),
        false,
        BuildPolicy::Automatic,
        RequestId::next(),
        false,
        false,
        ops::Channel::new(|_: BuildEvent| {}),
    )
    .await
    .unwrap();
    assert!(count(&test_file) > 0, "main-only launch must not clear test-source errors");
    write(&root, "src/test/java/a/AppTest.java", fixed_test);
    ops::java::java_resolve_launch(
        &host,
        "main",
        root.clone(),
        true,
        BuildPolicy::Automatic,
        RequestId::next(),
        false,
        false,
        ops::Channel::new(|_: BuildEvent| {}),
    )
    .await
    .unwrap();
    assert_eq!(count(&test_file), 0, "test launch must clear stale test-source build diagnostics");

    // 4. Reloading Maven clears diagnostics reported by the IDE's Java build service.
    write(&root, "src/main/java/a/App.java", broken_main);
    let built = ops::build::build_run(
        &host,
        "main",
        BuildKind::Build,
        None,
        None,
        false,
        RequestId::next(),
        vec![],
        ops::Channel::new(|_: BuildEvent| {}),
    )
    .await
    .unwrap();
    assert!(!built.success);
    assert!(count(&main_file) > 0);
    ops::build::build_sync(
        &host,
        "main",
        ide_build::BuildTool::Maven,
        RequestId::next(),
        true,
        vec![],
        None,
        ops::Channel::new(|_| {}),
        false,
        false,
    )
    .await
    .unwrap();
    assert_eq!(count(&main_file), 0, "Maven reload must clear diagnostics reported by service_build_result");

    host.shutdown().await;
}
