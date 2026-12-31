//! Opt-in build-tool integration checks: cargo test -p ide-run --test tomcat_artifact -- --ignored
use std::{fs, path::Path, process::Command};

fn write(root: &Path, path: &str, text: &str) {
    let path = root.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// A successful sync of `reload` that wrote the given class files.
fn synced(reload: bool, classes: &[&Path]) -> ide_run::tomcat::TomcatSyncResult {
    let normalized = |path: &Path| path.to_string_lossy().replace('\\', "/");
    ide_run::tomcat::TomcatSyncResult {
        synced: true,
        reload,
        changed_classes: classes.iter().map(|path| normalized(path)).collect(),
    }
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
    assert!(!ide_run::tomcat::sync_outputs(&base, &module, &paths[..1], cached.as_deref(), false, &[]).unwrap().synced);
    let sync =
        |resources_only| ide_run::tomcat::sync_outputs(&base, &module, &paths, cached.as_deref(), resources_only, &[]);
    assert!(sync(true).unwrap().synced);
    assert_eq!(fs::read_to_string(deployment.join("index.jsp")).unwrap(), "updated");
    assert_eq!(fs::read_to_string(classes.join("app.properties")).unwrap(), "updated");
    assert_eq!(fs::read_to_string(classes.join("App.class")).unwrap(), "deployed");
    assert!(sync(false).unwrap().synced);
    assert_eq!(fs::read_to_string(classes.join("App.class")).unwrap(), "compiled");
    assert!(!classes.join("Core.class").exists());

    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
    fs::write(dependency.join("Core.class"), "changed").unwrap();
    fs::OpenOptions::new().write(true).open(dependency.join("Core.class")).unwrap().set_modified(later).unwrap();
    // Without an archive mapped for the changed dependency the WAR has to be rebuilt.
    assert!(!sync(false).unwrap().synced);

    // Mapped to its archive, the same change patches `WEB-INF/lib` instead.
    let lib = deployment.join("WEB-INF/lib/demo-core-1.0.jar");
    fs::create_dir_all(lib.parent().unwrap()).unwrap();
    {
        let mut w = zip::ZipWriter::new(fs::File::create(&lib).unwrap());
        w.start_file("Core.class", zip::write::SimpleFileOptions::default()).unwrap();
        std::io::Write::write_all(&mut w, b"old").unwrap();
        w.finish().unwrap();
    }
    let libs = [ide_run::tomcat::LibModule { output: dependency.clone(), jar: "WEB-INF/lib/demo-core-1.0.jar".into() }];
    let result = ide_run::tomcat::sync_outputs(&base, &module, &paths, cached.as_deref(), false, &libs).unwrap();
    assert_eq!(result, synced(false, &[&dependency.join("Core.class")]));
    assert_eq!(read_jar_entry_in_dir(&deployment, "demo-core-1.0.jar", "Core.class"), "changed");
}

fn copy_tree(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        if entry.file_name() == "target" {
            continue;
        }
        let dest = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &dest);
        } else {
            fs::copy(entry.path(), dest).unwrap();
        }
    }
}

fn jar_entry(dir: &Path, jar: &str, entry: &str) -> Option<Vec<u8>> {
    let file = fs::File::open(dir.join("WEB-INF/lib").join(jar)).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let mut entry = archive.by_name(entry).ok()?;
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut entry, &mut bytes).ok()?;
    Some(bytes)
}

#[test]
#[ignore = "requires Maven and a JDK; downloads Maven plugins"]
fn maven_fixture_tomcat_multimodule_patches_dependency_archives() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/tomcat-multimodule");
    let tmp = tempfile::Builder::new().prefix("tomcat multimodule ").tempdir().unwrap();
    let root = tmp.path();
    copy_tree(&fixture, root);
    let cache = root.join("工作 cache");
    let model = ide_build::load(root, &cache, None);
    let mut plan = ide_build::web::build(root, &model, "maven:web/pom.xml", &cache).unwrap();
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
    let mut config: ide_run::RunConfig = serde_json::from_value(serde_json::json!({
        "id": "tomcat:fixture", "name": "Tomcat", "kind": "tomcat", "command": "catalina",
        "args": [], "env": {}, "detected": false, "isTest": false
    }))
    .unwrap();
    config.cwd = Some("web".into());
    config.extras.params.insert("artifact".into(), "maven:web/pom.xml".into());
    fs::create_dir_all(root.join("tomcat")).unwrap();
    config.extras.params.insert("tomcatHome".into(), root.join("tomcat").to_string_lossy().into_owned());
    let base = ide_run::tomcat::effective_base_dir(root, &cache, &config).unwrap();
    let deployed = ide_run::tomcat::deployment(root, &base, &config, false).unwrap();
    let state = ide_run::tomcat::state_dir(&base, &config);
    let war = root.join("web/target/tomcat-web-0.1.0.war");
    let war_mtime = fs::metadata(&war).unwrap().modified().unwrap();
    let service_jar = deployed.join("WEB-INF/lib/tomcat-service-0.1.0.jar");
    let service_mtime = fs::metadata(&service_jar).unwrap().modified().unwrap();
    let common = root.join("common/target/classes");
    let service = root.join("service/target/classes");
    let module = root.join("web");
    let paths = [root.join("web/target/classes"), common.clone(), service.clone()];
    let libs = [
        ide_run::tomcat::LibModule { output: common.clone(), jar: "WEB-INF/lib/tomcat-common-0.1.0.jar".into() },
        ide_run::tomcat::LibModule { output: service.clone(), jar: "WEB-INF/lib/tomcat-service-0.1.0.jar".into() },
    ];

    // Nothing changed since the WAR was deployed.
    let idle = ide_run::tomcat::sync_outputs(&state, &module, &paths, None, false, &libs).unwrap();
    assert_eq!(idle, synced(false, &[]));

    // Edit a class in `common` and compile it, as the IDE build does.
    let greeting = root.join("common/src/main/java/com/example/common/Greeting.java");
    fs::write(&greeting, fs::read_to_string(&greeting).unwrap().replace("\"v1\"", "\"v2\"")).unwrap();
    let javac = Command::new("javac")
        .args(["-source", "1.8", "-target", "1.8", "-d"])
        .arg(&common)
        .arg(&greeting)
        .output()
        .unwrap();
    assert!(javac.status.success(), "{}", String::from_utf8_lossy(&javac.stderr));
    let compiled = fs::read(common.join("com/example/common/Greeting.class")).unwrap();
    let result = ide_run::tomcat::sync_outputs(&state, &module, &paths, None, false, &libs).unwrap();
    assert_eq!(result, synced(false, &[&common.join("com/example/common/Greeting.class")]));
    // The WAR is untouched and only the changed module's archive entry was patched.
    assert_eq!(fs::metadata(&war).unwrap().modified().unwrap(), war_mtime);
    assert_eq!(jar_entry(&deployed, "tomcat-common-0.1.0.jar", "com/example/common/Greeting.class"), Some(compiled));
    assert!(jar_entry(&deployed, "tomcat-common-0.1.0.jar", "META-INF/MANIFEST.MF").is_some());
    assert_eq!(fs::metadata(&service_jar).unwrap().modified().unwrap(), service_mtime);

    // Edit a class in `service`, a transitive dependency of the WAR, and compile it.
    let service_src = root.join("service/src/main/java/com/example/service/GreetingService.java");
    fs::write(
        &service_src,
        fs::read_to_string(&service_src)
            .unwrap()
            .replace("return greeting.message(name);", "return greeting.message(name) + \"!\";"),
    )
    .unwrap();
    let javac = Command::new("javac")
        .args(["-source", "1.8", "-target", "1.8", "-cp"])
        .arg(&common)
        .arg("-d")
        .arg(&service)
        .arg(&service_src)
        .output()
        .unwrap();
    assert!(javac.status.success(), "{}", String::from_utf8_lossy(&javac.stderr));
    let compiled = fs::read(service.join("com/example/service/GreetingService.class")).unwrap();
    let result = ide_run::tomcat::sync_outputs(&state, &module, &paths, None, false, &libs).unwrap();
    assert_eq!(result, synced(false, &[&service.join("com/example/service/GreetingService.class")]));
    assert_eq!(fs::metadata(&war).unwrap().modified().unwrap(), war_mtime);
    assert_eq!(
        jar_entry(&deployed, "tomcat-service-0.1.0.jar", "com/example/service/GreetingService.class"),
        Some(compiled)
    );
}

/// The CHIS shape: the WAR module has no Java sources, a custom `warSourceDirectory`
/// (`${basedir}/web`), `warName` differing from `finalName`, filtered resources, and all code
/// (including the servlet) lives in sibling jar modules. Changing a sibling module must patch
/// only its archive in `WEB-INF/lib`, leaving the WAR and the other archives untouched.
#[test]
#[ignore = "requires Maven and a JDK; downloads Maven plugins"]
fn maven_fixture_tomcat_chis_variant_patches_dependency_archives() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/tomcat-chis-multimodule");
    let tmp = tempfile::Builder::new().prefix("tomcat chis ").tempdir().unwrap();
    let root = tmp.path();
    copy_tree(&fixture, root);
    let cache = root.join("工作 cache");
    let model = ide_build::load(root, &cache, None);
    let mut plan = ide_build::web::build(root, &model, "maven:chis-boot/pom.xml", &cache).unwrap();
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
    // `warName` wins over `finalName` for the archive name.
    let war = root.join("chis-boot/target/rbmh-chis.war");
    assert!(war.is_file(), "expected the warName output at {}", war.display());
    let war_mtime = fs::metadata(&war).unwrap().modified().unwrap();

    let mut config: ide_run::RunConfig = serde_json::from_value(serde_json::json!({
        "id": "tomcat:chis", "name": "Tomcat", "kind": "tomcat", "command": "catalina",
        "args": [], "env": {}, "detected": false, "isTest": false
    }))
    .unwrap();
    config.cwd = Some("chis-boot".into());
    config.extras.params.insert("artifact".into(), "maven:chis-boot/pom.xml".into());
    fs::create_dir_all(root.join("tomcat")).unwrap();
    config.extras.params.insert("tomcatHome".into(), root.join("tomcat").to_string_lossy().into_owned());
    let base = ide_run::tomcat::effective_base_dir(root, &cache, &config).unwrap();
    let deployed = ide_run::tomcat::deployment(root, &base, &config, false).unwrap();
    let state = ide_run::tomcat::state_dir(&base, &config);
    // Web content comes from `web/` (warSourceDirectory) and filtered resources from target/classes.
    assert!(deployed.join("index.html").is_file());
    assert!(deployed.join("WEB-INF/web.xml").is_file());
    let props = fs::read_to_string(deployed.join("WEB-INF/classes/app.properties")).unwrap();
    assert!(props.contains("app.mode=dev"), "{props}");
    for jar in ["chis-common-0.1.0.jar", "chis-her-0.1.0.jar", "chis-ehr-0.1.0.jar"] {
        assert!(deployed.join("WEB-INF/lib").join(jar).is_file(), "missing {jar}");
    }
    let her_jar = deployed.join("WEB-INF/lib/chis-her-0.1.0.jar");
    let ehr_jar = deployed.join("WEB-INF/lib/chis-ehr-0.1.0.jar");
    let her_mtime = fs::metadata(&her_jar).unwrap().modified().unwrap();

    let common = root.join("chis-common/target/classes");
    let her = root.join("chis-her/target/classes");
    let ehr = root.join("chis-ehr/target/classes");
    let module = root.join("chis-boot");
    let paths = [root.join("chis-boot/target/classes"), common.clone(), her.clone(), ehr.clone()];
    let libs = [
        ide_run::tomcat::LibModule { output: common.clone(), jar: "WEB-INF/lib/chis-common-0.1.0.jar".into() },
        ide_run::tomcat::LibModule { output: her.clone(), jar: "WEB-INF/lib/chis-her-0.1.0.jar".into() },
        ide_run::tomcat::LibModule { output: ehr.clone(), jar: "WEB-INF/lib/chis-ehr-0.1.0.jar".into() },
    ];

    // Nothing changed since the WAR was deployed.
    let idle = ide_run::tomcat::sync_outputs(&state, &module, &paths, None, false, &libs).unwrap();
    assert_eq!(idle, synced(false, &[]));

    // Edit a class in `chis-common`, a transitive dependency of the WAR.
    let greeting = root.join("chis-common/src/main/java/com/example/common/Greeting.java");
    fs::write(&greeting, fs::read_to_string(&greeting).unwrap().replace("\"v1\"", "\"v2\"")).unwrap();
    let javac = Command::new("javac")
        .args(["-source", "1.8", "-target", "1.8", "-d"])
        .arg(&common)
        .arg(&greeting)
        .output()
        .unwrap();
    assert!(javac.status.success(), "{}", String::from_utf8_lossy(&javac.stderr));
    let compiled = fs::read(common.join("com/example/common/Greeting.class")).unwrap();
    let result = ide_run::tomcat::sync_outputs(&state, &module, &paths, None, false, &libs).unwrap();
    assert_eq!(result, synced(false, &[&common.join("com/example/common/Greeting.class")]));
    assert_eq!(fs::metadata(&war).unwrap().modified().unwrap(), war_mtime);
    assert_eq!(jar_entry(&deployed, "chis-common-0.1.0.jar", "com/example/common/Greeting.class"), Some(compiled));
    assert!(jar_entry(&deployed, "chis-common-0.1.0.jar", "META-INF/MANIFEST.MF").is_some());
    assert_eq!(fs::metadata(&her_jar).unwrap().modified().unwrap(), her_mtime);
    let ehr_mtime = fs::metadata(&ehr_jar).unwrap().modified().unwrap();

    // Edit a class in `chis-ehr`, a direct dependency of the WAR that serves the endpoint.
    let service = root.join("chis-ehr/src/main/java/com/example/ehr/EhrService.java");
    fs::write(&service, fs::read_to_string(&service).unwrap().replace("HerMark.mark()", "HerMark.mark() + \"!\""))
        .unwrap();
    let cp = std::env::join_paths([&common, &her]).unwrap();
    let javac = Command::new("javac")
        .args(["-source", "1.8", "-target", "1.8", "-cp"])
        .arg(&cp)
        .arg("-d")
        .arg(&ehr)
        .arg(&service)
        .output()
        .unwrap();
    assert!(javac.status.success(), "{}", String::from_utf8_lossy(&javac.stderr));
    let compiled = fs::read(ehr.join("com/example/ehr/EhrService.class")).unwrap();
    let result = ide_run::tomcat::sync_outputs(&state, &module, &paths, None, false, &libs).unwrap();
    assert_eq!(result, synced(false, &[&ehr.join("com/example/ehr/EhrService.class")]));
    assert_eq!(fs::metadata(&war).unwrap().modified().unwrap(), war_mtime);
    assert_eq!(jar_entry(&deployed, "chis-ehr-0.1.0.jar", "com/example/ehr/EhrService.class"), Some(compiled));
    assert_eq!(fs::metadata(&her_jar).unwrap().modified().unwrap(), her_mtime);
    let ehr_mtime_after = fs::metadata(&ehr_jar).unwrap().modified().unwrap();
    assert_ne!(ehr_mtime_after, ehr_mtime);

    // Edit web content under the custom `web/` directory: resources-only sync updates it.
    write(root, "chis-boot/web/index.html", "<h1>updated from web/</h1>");
    let result = ide_run::tomcat::sync_outputs(&state, &module, &paths, None, true, &libs).unwrap();
    assert_eq!(result, synced(false, &[]));
    assert_eq!(fs::read_to_string(deployed.join("index.html")).unwrap(), "<h1>updated from web/</h1>");
    assert_eq!(fs::metadata(&ehr_jar).unwrap().modified().unwrap(), ehr_mtime_after);

    // A new class cannot be HotSwapped: the caller reloads the webapp after the patch.
    let extra = root.join("chis-her/src/main/java/com/example/her/Extra.java");
    write(
        root,
        "chis-her/src/main/java/com/example/her/Extra.java",
        "package com.example.her;\npublic final class Extra {}\n",
    );
    let javac =
        Command::new("javac").args(["-source", "1.8", "-target", "1.8", "-d"]).arg(&her).arg(&extra).output().unwrap();
    assert!(javac.status.success(), "{}", String::from_utf8_lossy(&javac.stderr));
    let result = ide_run::tomcat::sync_outputs(&state, &module, &paths, None, false, &libs).unwrap();
    assert_eq!(result, synced(true, &[&her.join("com/example/her/Extra.class")]));
    assert_eq!(fs::metadata(&war).unwrap().modified().unwrap(), war_mtime);
    assert!(jar_entry(&deployed, "chis-her-0.1.0.jar", "com/example/her/Extra.class").is_some());
}
