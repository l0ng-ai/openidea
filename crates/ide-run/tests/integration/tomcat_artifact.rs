//! Opt-in build-tool integration checks: cargo test -p ide-run --test tomcat_artifact -- --ignored
use std::{fs, path::Path, process::Command};

fn write(root: &Path, path: &str, text: &str) {
    let path = root.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn build_and_deploy(root: &Path, id: &str, expected: &Path) {
    let cache = root.join("工作 cache");
    let model = ide_build::load(root, &cache, None);
    let mut plan = ide_build::web::build(root, &model, id, &cache).unwrap();
    plan.resolve_project(root, &std::env::vars().collect(), &ide_core::CancellationToken::new()).unwrap();
    let output = Command::new(&plan.command)
        .args(&plan.args)
        .envs(&plan.env)
        .current_dir(root.join(&plan.cwd))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let manifest = fs::read_to_string(cache.join("artifact-path.txt")).unwrap();
    assert_eq!(Path::new(manifest.trim()).canonicalize().unwrap(), expected.canonicalize().unwrap());
    let mut config: ide_run::RunConfig = serde_json::from_value(serde_json::json!({
        "id": "tomcat:test", "name": "Tomcat", "kind": "tomcat", "command": "catalina",
        "args": [], "env": {}, "detected": false, "isTest": false
    }))
    .unwrap();
    config.cwd = Some("timesheet".into());
    config.extras.params.insert("artifact".into(), id.into());
    let deployed = ide_run::tomcat::deployment(root, &cache, &config, false).unwrap();
    assert_eq!(fs::read_to_string(deployed.join("index.html")).unwrap(), "issue 515 timesheet");
    let siblings: Vec<_> = fs::read_dir(expected.parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.contains(".war."))
        .collect();
    assert!(siblings.is_empty(), "Unexpected WAR siblings: {siblings:?}");
}

#[test]
#[ignore = "requires Maven and downloads Maven plugins"]
fn maven_jar_goal_after_war_does_not_change_the_tomcat_deployment() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    write(
        root,
        "pom.xml",
        r#"<project>
          <modelVersion>4.0.0</modelVersion>
          <groupId>test</groupId><artifactId>web</artifactId><version>1</version><packaging>war</packaging>
          <build><plugins>
            <plugin><artifactId>maven-war-plugin</artifactId><version>3.4.0</version>
              <configuration><failOnMissingWebXml>false</failOnMissingWebXml></configuration>
            </plugin>
            <plugin><artifactId>maven-jar-plugin</artifactId><version>2.6</version>
              <executions><execution><phase>package</phase><goals><goal>jar</goal></goals></execution></executions>
            </plugin>
          </plugins></build>
        </project>"#,
    );
    write(root, "src/main/webapp/index.html", "issue 515 timesheet");
    // The last goal replaces project.artifact.file with the JAR, which has no index.html.
    build_and_deploy(root, "maven:pom.xml", &root.join("target/web-1.jar"));
}

#[test]
#[ignore = "requires Maven and downloads Maven plugins"]
fn maven_packaged_artifacts_deploy_from_root_and_nested_reactors() {
    for (reactor, module, custom) in
        [("", "", false), ("", "timesheet", false), ("parent", "apps/timesheet", true), ("timesheet", "", true)]
    {
        let tmp = tempfile::Builder::new().prefix("tomcat maven ").tempdir().unwrap();
        let root = tmp.path();
        let reactor_dir = root.join(reactor);
        let module_dir = reactor_dir.join(module);
        let plugins = "<pluginManagement><plugins><plugin><artifactId>maven-war-plugin</artifactId><version>3.4.0</version><configuration><failOnMissingWebXml>false</failOnMissingWebXml></configuration></plugin></plugins></pluginManagement>";
        let parent = if module.is_empty() && custom {
            write(&reactor_dir, ".mvn/maven.config", "-Drevision=2\n");
            "<groupId>test</groupId><version>${revision}</version><properties><revision>1</revision></properties>"
                .to_owned()
        } else if module.is_empty() {
            "<groupId>test</groupId><version>1</version>".to_owned()
        } else {
            write(
                &reactor_dir,
                "pom.xml",
                &format!(
                    "<project><modelVersion>4.0.0</modelVersion><groupId>test</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>core</module><module>{module}</module></modules><build>{plugins}</build></project>"
                ),
            );
            write(
                &reactor_dir,
                "core/pom.xml",
                "<project><modelVersion>4.0.0</modelVersion><parent><groupId>test</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>core</artifactId></project>",
            );
            let relative = "../".repeat(module.split('/').count());
            format!(
                "<parent><groupId>test</groupId><artifactId>parent</artifactId><version>1</version><relativePath>{relative}pom.xml</relativePath></parent>"
            )
        };
        let dependency = if module.is_empty() {
            ""
        } else {
            "<dependencies><dependency><groupId>test</groupId><artifactId>core</artifactId><version>1</version></dependency></dependencies>"
        };
        let output = if custom {
            "<directory>${project.basedir}/custom output</directory><finalName>custom-timesheet</finalName>"
        } else {
            "<finalName>timesheet</finalName>"
        };
        write(
            &module_dir,
            "pom.xml",
            &format!(
                "<project><modelVersion>4.0.0</modelVersion>{parent}<artifactId>timesheet</artifactId><packaging>war</packaging>{dependency}<build>{plugins}{output}</build></project>"
            ),
        );
        write(&module_dir, "src/main/webapp/index.html", "issue 515 timesheet");
        if custom && !module.is_empty() {
            for dir in [&reactor_dir, &reactor_dir.join("core"), &module_dir] {
                let pom = dir.join("pom.xml");
                let text =
                    fs::read_to_string(&pom).unwrap().replace("<version>1</version>", "<version>${revision}</version>");
                fs::write(pom, text).unwrap();
            }
            let pom = reactor_dir.join("pom.xml");
            fs::write(
                &pom,
                fs::read_to_string(&pom).unwrap().replace(
                    "<packaging>pom</packaging>",
                    "<packaging>pom</packaging><properties><revision>1</revision></properties>",
                ),
            )
            .unwrap();
            write(&reactor_dir, ".mvn/maven.config", "-Drevision=2\n");
            write(&module_dir, ".mvn/maven.config", "-Drevision=3\n");
        }
        let pom = module_dir.join("pom.xml").strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
        let expected =
            module_dir.join(if custom { "custom output/custom-timesheet.war" } else { "target/timesheet.war" });
        build_and_deploy(root, &format!("maven:{pom}"), &expected);
    }
}

#[test]
#[ignore = "requires Gradle"]
fn gradle_packaged_artifacts_deploy_with_custom_archive_names() {
    for module in ["", "apps/timesheet"] {
        let tmp = tempfile::Builder::new().prefix("tomcat gradle ").tempdir().unwrap();
        let root = tmp.path();
        let settings = if module.is_empty() {
            "rootProject.name = 'timesheet'\n"
        } else {
            "rootProject.name = 'timesheet'\ninclude 'apps:timesheet'\n"
        };
        write(root, "settings.gradle", settings);
        write(
            &root.join(module),
            "build.gradle",
            "plugins { id 'war' }\ntasks.named('war') { archiveFileName = 'custom-timesheet.war'; destinationDirectory = layout.projectDirectory.dir('custom output') }\n",
        );
        write(&root.join(module), "src/main/webapp/index.html", "issue 515 timesheet");
        let project = if module.is_empty() { ":" } else { ":apps:timesheet" };
        build_and_deploy(
            root,
            &format!("gradle:{project}"),
            &root.join(module).join("custom output/custom-timesheet.war"),
        );
    }
}

fn read_jar_entry_in_dir(dir: &Path, jar_name: &str, entry_name: &str) -> String {
    let jar_bytes = fs::read(dir.join("WEB-INF/lib").join(jar_name)).unwrap();
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(jar_bytes)).unwrap();
    let mut entry = archive.by_name(entry_name).unwrap();
    let mut text = String::new();
    std::io::Read::read_to_string(&mut entry, &mut text).unwrap();
    text
}

#[test]
#[ignore = "requires Maven and downloads Maven plugins"]
fn maven_sibling_reactor_rebuilds_dependency_into_war() {
    let tmp = tempfile::Builder::new().prefix("tomcat sibling maven ").tempdir().unwrap();
    let root = tmp.path();
    let cache = root.join("工作 cache");
    let plugins = "<pluginManagement><plugins><plugin><artifactId>maven-war-plugin</artifactId><version>3.4.0</version><configuration><failOnMissingWebXml>false</failOnMissingWebXml></configuration></plugin></plugins></pluginManagement>";
    write(
        root,
        "parent/pom.xml",
        &format!(
            "<project><modelVersion>4.0.0</modelVersion><groupId>test</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging><modules><module>../common</module><module>../app</module></modules><properties><maven.compiler.source>1.8</maven.compiler.source><maven.compiler.target>1.8</maven.compiler.target></properties><build>{plugins}</build></project>"
        ),
    );
    write(
        root,
        "common/pom.xml",
        "<project><modelVersion>4.0.0</modelVersion><parent><groupId>test</groupId><artifactId>parent</artifactId><version>1.0</version><relativePath>../parent/pom.xml</relativePath></parent><artifactId>common</artifactId></project>",
    );
    write(
        root,
        "app/pom.xml",
        "<project><modelVersion>4.0.0</modelVersion><parent><groupId>test</groupId><artifactId>parent</artifactId><version>1.0</version><relativePath>../parent/pom.xml</relativePath></parent><artifactId>app</artifactId><packaging>war</packaging><dependencies><dependency><groupId>test</groupId><artifactId>common</artifactId><version>1.0</version></dependency></dependencies><build><finalName>app</finalName></build></project>",
    );
    write(
        root,
        "common/src/main/java/demo/Greeting.java",
        "package demo; public class Greeting { public static String value() { return \"v1\"; } }",
    );
    write(root, "common/src/main/resources/greeting.txt", "v1");
    write(
        root,
        "app/src/main/java/demo/App.java",
        "package demo; public class App { public static String call() { return Greeting.value(); } }",
    );
    write(root, "app/src/main/webapp/index.html", "sibling war");

    let model = ide_build::load(root, &cache, None);
    let modules: Vec<std::path::PathBuf> =
        model.maven.iter().flat_map(|m| m.projects.iter().map(|p| std::path::PathBuf::from(&p.dir))).collect();
    let mut config: ide_run::RunConfig = serde_json::from_value(serde_json::json!({
        "id": "tomcat:sibling", "name": "Tomcat", "kind": "tomcat", "command": "catalina",
        "args": [], "env": {}, "detected": false, "isTest": false
    }))
    .unwrap();
    config.cwd = Some("app".into());
    config.extras.params.insert("artifact".into(), "maven:app/pom.xml".into());

    let run_build = || {
        let mut plan = ide_build::web::build(root, &model, "maven:app/pom.xml", &cache).unwrap();
        assert_eq!(plan.cwd, "parent");
        assert_eq!(&plan.args[..3], &["-pl", "../app", "-am"]);
        plan.resolve_project(root, &std::env::vars().collect(), &ide_core::CancellationToken::new()).unwrap();
        let output = Command::new(&plan.command)
            .args(&plan.args)
            .envs(&plan.env)
            .current_dir(root.join(&plan.cwd))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        ide_run::tomcat::deployment(root, &cache, &config, false).unwrap()
    };

    let deployed = run_build();
    assert_eq!(read_jar_entry_in_dir(&deployed, "common-1.0.jar", "greeting.txt"), "v1");
    assert!(ide_run::tomcat::artifact_is_current(root, &cache, &config, &modules));

    write(
        root,
        "common/src/main/java/demo/Greeting.java",
        "package demo; public class Greeting { public static String value() { return \"v2\"; } }",
    );
    write(root, "common/src/main/resources/greeting.txt", "v2");
    let newer = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
    for rel in ["common/src/main/java/demo/Greeting.java", "common/src/main/resources/greeting.txt"] {
        fs::OpenOptions::new().write(true).open(root.join(rel)).unwrap().set_modified(newer).unwrap();
    }
    assert!(!ide_run::tomcat::artifact_is_current(root, &cache, &config, &modules));

    let deployed = run_build();
    assert_eq!(read_jar_entry_in_dir(&deployed, "common-1.0.jar", "greeting.txt"), "v2");
}

#[test]
fn tomcat_sync_uses_the_war_modules_cached_output_only() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let module = root.join("web");
    let cache = root.join("cache");
    let base = root.join("tomcat");
    let deployment = base.join("deployment");
    let classes = deployment.join("WEB-INF/classes");
    let out = cache.join("java-build/web/out/demo.web/classes");
    let dependency = cache.join("java-build/web/out/demo.core/classes");
    write(
        &module,
        "pom.xml",
        "<project><groupId>demo</groupId><artifactId>web</artifactId><version>1</version><packaging>war</packaging></project>",
    );
    let project = |dir, output| ide_build::jbuild::ProjectModel {
        dir,
        main: ide_build::jbuild::SourceSet { output, ..Default::default() },
        ..Default::default()
    };
    let reactor = ide_build::jbuild::ReactorModel {
        version: 1,
        projects: vec![project(root.join("core"), dependency.clone()), project(module.clone(), out.clone())],
    };
    write(&cache, "java-build/web/model.json", &serde_json::to_string(&reactor).unwrap());
    let model = ide_build::load(root, &cache, None);
    let cached = ide_build::jbuild::recorded_main_output(root, &cache, &model, &module);
    assert_eq!(cached.as_ref(), Some(&out));
    write(&module, "src/main/webapp/index.jsp", "updated");
    write(&out, "App.class", "compiled");
    write(&out, "app.properties", "updated");
    write(&dependency, "Core.class", "dependency");
    write(&classes, "App.class", "deployed");
    write(&base, "artifact-path.txt", "web.war");
    let paths = [dependency.clone(), out.clone()];
    assert!(!ide_run::tomcat::sync_outputs(&base, &module, &paths[..1], cached.as_deref(), false).unwrap());
    let sync =
        |resources_only| ide_run::tomcat::sync_outputs(&base, &module, &paths, cached.as_deref(), resources_only);
    assert!(sync(true).unwrap());
    assert_eq!(fs::read_to_string(deployment.join("index.jsp")).unwrap(), "updated");
    assert_eq!(fs::read_to_string(classes.join("app.properties")).unwrap(), "updated");
    assert_eq!(fs::read_to_string(classes.join("App.class")).unwrap(), "deployed");
    assert!(sync(false).unwrap());
    assert_eq!(fs::read_to_string(classes.join("App.class")).unwrap(), "compiled");
    assert!(!classes.join("Core.class").exists());

    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
    fs::File::create(dependency.join("Core.class")).unwrap().set_modified(later).unwrap();
    assert!(!sync(false).unwrap());
}
