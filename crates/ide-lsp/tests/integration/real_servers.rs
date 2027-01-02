//! Integration tests against real language servers. The server tests are
//! `#[ignore]`d; run with `cargo test -p ide-lsp --test real_servers -- --ignored`.

use ide_core::event::ServerStatus;
use ide_core::{DocId, IdeEvent, LanguageId, Pos, Range};
use ide_language::{LanguageConfig, LanguageRegistry, LanguageServerConfig};
use ide_lsp::LspManager;
use ide_lsp::types::GotoKind;
use ide_text::AppliedChange;
use parking_lot::Mutex;
use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

type Events = Arc<Mutex<Vec<IdeEvent>>>;

fn manager(root: &Path, registry: LanguageRegistry) -> (Arc<LspManager>, Events) {
    let events: Events = Arc::default();
    let sink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    (LspManager::new(root.to_path_buf(), Arc::new(registry), sink), events)
}

fn last_status(events: &Events, name: &str) -> Option<(ServerStatus, Option<String>)> {
    events.lock().iter().rev().find_map(|e| match e {
        IdeEvent::LanguageServer { name: n, status, message, .. } if n == name => Some((*status, message.clone())),
        _ => None,
    })
}

/// Retries `f` until it yields `Some` (servers answer emptily while indexing).
async fn retry<T, F: Future<Output = Option<T>>>(what: &str, timeout: Duration, mut f: impl FnMut() -> F) -> T {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(v) = f().await {
            return v;
        }
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

fn lang(id: &str, ext: &str, server: LanguageServerConfig) -> LanguageConfig {
    LanguageConfig {
        id: LanguageId::new(id),
        name: id.into(),
        extensions: vec![ext.into()],
        filenames: vec![],
        first_line: None,
        line_comment: None,
        block_comment: None,
        indent: None,
        ui_mode: None,
        framework_ui_modes: Vec::new(),
        framework_files: Vec::new(),
        formatter: None,
        scratch_template: None,
        injections: false,
        rainbow_brackets: Default::default(),
        editing: Default::default(),
        tree_sitter: None,
        language_servers: vec![server],
        debugger: None,
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires OPENIDEA_TEST_JDTLS and OPENIDEA_TEST_GRADLE_HOME, with JDK 21+"]
async fn shared_jdtls_imports_independent_gradle_builds_and_external_root() {
    use serde_json::json;

    let jdtls = std::env::var("OPENIDEA_TEST_JDTLS").expect("set OPENIDEA_TEST_JDTLS");
    let gradle_home = std::env::var("OPENIDEA_TEST_GRADLE_HOME").expect("set OPENIDEA_TEST_GRADLE_HOME");
    let dir = tempfile::tempdir().unwrap();
    let temp_root = ide_core::canonicalize(dir.path()).unwrap();
    let root = temp_root.join("workspace");
    std::fs::create_dir(&root).unwrap();
    let root = ide_core::canonicalize(root).unwrap();
    let external = temp_root.join("external");
    let mut files = Vec::new();
    for (name, build) in [("alpha", root.join("alpha")), ("beta", root.join("beta")), ("external", external.clone())] {
        let source_dir = build.join("app/src/main/java/demo");
        std::fs::create_dir_all(&source_dir).unwrap();
        std::fs::write(build.join("settings.gradle"), format!("rootProject.name = '{name}'\ninclude 'app'\n")).unwrap();
        std::fs::write(build.join("build.gradle"), "").unwrap();
        std::fs::write(build.join("app/build.gradle"), "plugins { id 'java' }\n").unwrap();
        let source = format!(
            "package demo; public class Main {{ public static void main(String[] args) {{ {name}Marker(); }} static void {name}Marker() {{}} }}\n"
        );
        let path = source_dir.join("Main.java");
        std::fs::write(&path, &source).unwrap();
        files.push((name, path, source));
    }
    let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
    java.language_servers.retain(|s| s.name == "jdtls");
    let server = &mut java.language_servers[0];
    server.command = jdtls;
    server.env.insert("GRADLE_USER_HOME".into(), dir.path().join("gradle-user-home").to_string_lossy().into_owned());
    server.args.extend(["-data".into(), dir.path().join("jdtls-data").to_string_lossy().into_owned()]);
    let options = server.initialization_options.as_mut().unwrap().as_table_mut().unwrap();
    let settings = options.get_mut("settings").unwrap().as_table_mut().unwrap();
    let java_settings = settings.get_mut("java").unwrap().as_table_mut().unwrap();
    let imports = java_settings.get_mut("import").unwrap().as_table_mut().unwrap();
    let gradle = imports.get_mut("gradle").unwrap().as_table_mut().unwrap();
    gradle.insert("home".into(), toml::Value::String(gradle_home));
    gradle.insert("wrapper".into(), toml::Value::try_from(json!({"enabled": false})).unwrap());
    if let Ok(home) = std::env::var("OPENIDEA_TEST_GRADLE_JAVA_HOME") {
        gradle.insert("java".into(), toml::Value::try_from(json!({"home": home})).unwrap());
    }
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![java]));
    mgr.set_jdtls_shared_hook(Box::new(|| true));
    mgr.set_content_roots(vec![external]);
    for (_, path, source) in &files {
        mgr.did_open(DocId::next(), path, &LanguageId::new("java"), 1, source);
    }
    retry("shared jdtls ready", Duration::from_secs(60), || {
        let status = last_status(&events, "jdtls");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, message)) = &status {
            panic!("shared jdtls failed: {message:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    for (name, path, _) in &files {
        let cp = retry(&format!("{name} Gradle classpath"), Duration::from_secs(180), || async {
            let cp =
                tokio::time::timeout(Duration::from_secs(10), mgr.java_classpath(path, false, &Default::default()))
                    .await
                    .ok()?
                    .ok()?;
            cp.class_paths.iter().any(|p| p.contains(&format!("/{name}/app/"))).then_some(cp)
        })
        .await;
        assert!(
            cp.class_paths
                .iter()
                .all(|p| !files.iter().any(|(other, _, _)| other != name && p.contains(&format!("/{other}/app/")))),
            "classpath leaked between builds: {cp:?}"
        );
        let launch = tokio::time::timeout(
            Duration::from_secs(30),
            mgr.java_launch(path, false, false, false, false, &Default::default()),
        )
        .await
        .expect("launch resolution timed out")
        .expect("launch resolution failed");
        assert_eq!(launch.class_paths, cp.class_paths, "launch resolved a different build for {name}");
    }
    let servers = mgr.servers().into_iter().filter(|s| s.name == "jdtls").collect::<Vec<_>>();
    assert_eq!(servers.len(), 1, "expected one JDT LS: {servers:?}");
    assert!(servers[0].pid.is_some(), "JDT LS process is not running");
    for (_, path, _) in [&files[0], &files[2]] {
        let bad = path.parent().unwrap().join("Broken.java");
        let bad_source = "package demo; class Broken { MissingType x; }";
        std::fs::write(&bad, bad_source).unwrap();
        mgr.did_open(DocId::next(), &bad, &LanguageId::new("java"), 1, bad_source);
        retry("diagnostics from shared JDT LS", Duration::from_secs(120), || {
            let found = events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { path, items, .. } if path.0 == bad && items.iter().any(|d| d.message.contains("MissingType"))));
            async move { found.then_some(()) }
        }).await;
    }
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// Java sources the `com.google.protobuf` Gradle plugin generated (in a custom build folder) are
/// found from another module. Plugin 0.8.x registers them only with the compile task and the
/// `idea` plugin, so Gradle's Eclipse model, which jdtls imports, leaves them out; 0.9.x adds
/// them to the source set.
async fn gradle_protobuf_generated_sources_resolve(plugin: &str) {
    use serde_json::json;

    let jdtls = std::env::var("OPENIDEA_TEST_JDTLS").expect("set OPENIDEA_TEST_JDTLS");
    let gradle_home = std::env::var("OPENIDEA_TEST_GRADLE_HOME").expect("set OPENIDEA_TEST_GRADLE_HOME");
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap().join("workspace");
    let write = |rel: &str, text: &str| {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    };
    write("settings.gradle", "rootProject.name = 'rpc'\ninclude 'protocol', 'app'\n");
    // Set before the plugin applies: 0.8.x reads the build folder then.
    write("build.gradle", "subprojects { layout.buildDirectory.set(layout.projectDirectory.dir('target')) }\n");
    write(
        "protocol/build.gradle",
        &format!("plugins {{\n  id 'java-library'\n  id 'com.google.protobuf' version '{plugin}'\n}}\n"),
    );
    write("protocol/src/main/proto/hello.proto", "syntax = \"proto3\";\npackage com.example.rpc;\n");
    // As `generateProto` writes it; protoc itself is not needed to import the build.
    let generated = write(
        "protocol/target/generated/source/proto/main/java/com/example/rpc/Hello.java",
        "package com.example.rpc;\npublic class Hello {\n  public static String greet() { return \"hi\"; }\n}\n",
    );
    write("app/build.gradle", "plugins { id 'java' }\ndependencies { implementation project(':protocol') }\n");
    let source = "package demo;\nimport com.example.rpc.Hello;\npublic class Main {\n  void run() { Hello.greet(); Hello. }\n}\n";
    let main = write("app/src/main/java/demo/Main.java", source);

    let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
    java.language_servers.retain(|s| s.name == "jdtls");
    let server = &mut java.language_servers[0];
    server.command = jdtls;
    server.env.insert("GRADLE_USER_HOME".into(), dir.path().join("gradle-user-home").to_string_lossy().into_owned());
    server.args.extend(["-data".into(), dir.path().join("jdtls-data").to_string_lossy().into_owned()]);
    let options = server.initialization_options.as_mut().unwrap().as_table_mut().unwrap();
    let settings = options.get_mut("settings").unwrap().as_table_mut().unwrap();
    let java_settings = settings.get_mut("java").unwrap().as_table_mut().unwrap();
    let imports = java_settings.get_mut("import").unwrap().as_table_mut().unwrap();
    let gradle = imports.get_mut("gradle").unwrap().as_table_mut().unwrap();
    gradle.insert("home".into(), toml::Value::String(gradle_home));
    gradle.insert("wrapper".into(), toml::Value::try_from(json!({"enabled": false})).unwrap());
    if let Ok(home) = std::env::var("OPENIDEA_TEST_GRADLE_JAVA_HOME") {
        gradle.insert("java".into(), toml::Value::try_from(json!({"home": home})).unwrap());
    }
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![java]));
    let doc = DocId::next();
    mgr.did_open(doc, &main, &LanguageId::new("java"), 1, source);
    retry("jdtls ready", Duration::from_secs(60), || {
        let status = last_status(&events, "jdtls");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, message)) = &status {
            panic!("jdtls failed: {message:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    let greet = Pos::new(3, source.lines().nth(3).unwrap().find("greet").unwrap() as u32);
    let defs = retry("definition in the generated source", Duration::from_secs(240), || async {
        mgr.goto(doc, greet, GotoKind::Definition).await.ok().filter(|d| d.iter().any(|d| d.path == generated))
    })
    .await;
    assert_eq!(defs.len(), 1, "{defs:?}");
    let dot = Pos::new(3, source.lines().nth(3).unwrap().rfind("Hello.").unwrap() as u32 + 6);
    retry("completion from the generated source", Duration::from_secs(30), || async {
        let list = mgr.completion(doc, dot, Some(".".into()), Default::default()).await.ok()?;
        list.items.iter().any(|i| i.label.starts_with("greet")).then_some(())
    })
    .await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires OPENIDEA_TEST_JDTLS and OPENIDEA_TEST_GRADLE_HOME, with JDK 21+ and network access"]
async fn gradle_protobuf_0_8_generated_sources_resolve() {
    gradle_protobuf_generated_sources_resolve("0.8.19").await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires OPENIDEA_TEST_JDTLS and OPENIDEA_TEST_GRADLE_HOME, with JDK 21+ and network access"]
async fn gradle_protobuf_0_9_generated_sources_resolve() {
    gradle_protobuf_generated_sources_resolve("0.9.4").await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires kmp-lsp on PATH (or OPENIDEA_TEST_KMP_LSP)"]
async fn kmp_lsp_java_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let path = root.join("Sample.java");
    let source = "class Sample {\n    static String greet() { return \"Hello\"; }\n    void run() { greet(); }\n}\n";
    std::fs::write(&path, source).unwrap();
    let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
    java.language_servers.retain(|s| s.name == "kmp-lsp");
    assert_eq!(java.language_servers.len(), 1);
    if let Ok(bin) = std::env::var("OPENIDEA_TEST_KMP_LSP") {
        java.language_servers[0].command = bin;
    }
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![java]));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("java"), 1, source);
    retry("kmp-lsp ready", Duration::from_secs(30), || {
        let status = last_status(&events, "kmp-lsp");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
            panic!("kmp-lsp failed: {msg:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    let hover = retry("Java hover", Duration::from_secs(30), || async {
        mgr.hover(doc, Pos::new(2, 18), Default::default()).await.ok().flatten()
    })
    .await;
    assert!(hover.contents.value.contains("greet"), "{}", hover.contents.value);
    let defs = retry("Java definition", Duration::from_secs(30), || async {
        mgr.goto(doc, Pos::new(2, 18), GotoKind::Definition).await.ok().filter(|d| !d.is_empty())
    })
    .await;
    assert_eq!(defs[0].path, path);
    assert_eq!(defs[0].range.start.line, 1);
    retry("Java completion", Duration::from_secs(30), || async {
        let list = mgr.completion(doc, Pos::new(2, 20), None, Default::default()).await.ok()?;
        list.items.iter().any(|i| i.label.starts_with("greet")).then_some(())
    })
    .await;
    let tokens = mgr.semantic_tokens(doc).await.unwrap().unwrap();
    assert!(!tokens.data.is_empty() && tokens.data.len() % 5 == 0);
    let error = mgr.java_debug_server(&path).await.unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::Unavailable);
    assert!(error.message.contains("jdtls"));
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires jdtls on PATH and a compatible JDK"]
async fn java_searches_skip_indexed_sources_but_keep_exclusions_outside_scope() {
    use ide_lsp::types::HierarchyDirection;
    use serde_json::json;

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("project");
    std::fs::create_dir(&root).unwrap();
    let root = ide_core::canonicalize(root).unwrap();
    std::fs::create_dir_all(root.join("src/demo/excluded")).unwrap();
    std::fs::write(root.join(".project"), "<projectDescription><name>search-scope</name><buildSpec><buildCommand><name>org.eclipse.jdt.core.javabuilder</name></buildCommand></buildSpec><natures><nature>org.eclipse.jdt.core.javanature</nature></natures></projectDescription>").unwrap();
    std::fs::write(root.join(".classpath"), "<classpath><classpathentry kind=\"src\" path=\"src\" excluding=\"demo/excluded/**\"/><classpathentry kind=\"con\" path=\"org.eclipse.jdt.launching.JRE_CONTAINER\"/><classpathentry kind=\"output\" path=\"bin\"/></classpath>").unwrap();
    let source = "package demo; public class Target { public static void target() {} }";
    let path = root.join("src/demo/Target.java");
    let caller = root.join("src/demo/Caller.java");
    let decoy = root.join("src/demo/Decoy.java");
    let excluded = root.join("src/demo/excluded/Excluded.java");
    let outside = root.join("Outside.java");
    std::fs::write(&path, source).unwrap();
    std::fs::write(&caller, "package demo; class Caller { void call() { Target.target(); } }").unwrap();
    // A source file mentioning the name without a usage, too large for transient opening.
    std::fs::write(&decoy, format!("package demo; class Decoy {{ void target() {{}} }}\n/*{}*/", " ".repeat(1 << 20)))
        .unwrap();
    std::fs::write(&excluded, "package demo.excluded; class Excluded {}").unwrap();
    std::fs::write(&outside, "class Outside {}").unwrap();
    let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
    java.language_servers.retain(|s| s.name == "jdtls");
    let server = &mut java.language_servers[0];
    if let Ok(bin) = std::env::var("OPENIDEA_TEST_JDTLS") {
        server.command = bin;
    }
    server.args.extend(["-data".into(), dir.path().join("metadata").to_string_lossy().into_owned()]);
    let bundle = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../java/java-usages/openidea-java-usages.jar");
    server
        .initialization_options
        .as_mut()
        .unwrap()
        .as_table_mut()
        .unwrap()
        .insert("bundles".into(), toml::Value::Array(vec![toml::Value::String(bundle.to_string_lossy().into_owned())]));
    let (mgr, _) = manager(&root, LanguageRegistry::from_configs(vec![java]));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("java"), 1, source);
    mgr.java_build(&path, false, &Default::default()).await.unwrap();
    let uri = ide_lsp::path_to_uri_string;
    let covered = retry("imported source scope", Duration::from_secs(120), || async {
        mgr.jdtls_command(
            &path,
            "openidea.workspace.coveredFiles",
            vec![json!([uri(&caller), uri(&decoy), uri(&excluded), uri(&outside),])],
        )
        .await
        .ok()
        .filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
    })
    .await;
    assert_eq!(covered, json!([uri(&caller), uri(&decoy)]));
    mgr.set_candidates_hook(Box::new(move |_, _| ide_lsp::CandidateFiles {
        files: vec![caller.clone(), decoy.clone()],
        limit_hit: false,
    }));
    let at = Pos::new(0, source.find("target()").unwrap() as u32);
    let refs = mgr.references_streaming(doc, at, false, true, false, Default::default(), None).await.unwrap();
    assert_eq!(refs.locations.len(), 1);
    assert!(refs.locations[0].path.ends_with("Caller.java"));
    assert_eq!(refs.incomplete, None, "the indexed decoy must not be transiently opened");
    let calls = mgr.call_hierarchy(doc, at, HierarchyDirection::Incoming, Default::default()).await.unwrap();
    assert_eq!(calls.items.len(), 1);
    assert!(calls.items[0].path.ends_with("Caller.java"));
    assert_eq!(calls.incomplete, None);
    mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires jdtls on PATH and a compatible JDK"]
async fn lombok_generated_members_appear_in_document_symbols() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let source = include_str!("../fixtures/LombokSymbols.java");
    let path = root.join("src/demo/LombokSymbols.java");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, source).unwrap();
    let agent = ide_core::canonicalize(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../java/lombok/lombok-1.18.48-openidea.4.jar"),
    )
    .unwrap();
    std::fs::write(
        root.join(".project"),
        "<projectDescription><name>lombok-symbols</name><buildSpec><buildCommand>\
         <name>org.eclipse.jdt.core.javabuilder</name></buildCommand></buildSpec><natures>\
         <nature>org.eclipse.jdt.core.javanature</nature></natures></projectDescription>",
    )
    .unwrap();
    let library = agent.to_string_lossy().replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;");
    std::fs::write(
        root.join(".classpath"),
        format!(
            "<classpath><classpathentry kind=\"src\" path=\"src\"/>\
             <classpathentry kind=\"con\" path=\"org.eclipse.jdt.launching.JRE_CONTAINER\"/>\
             <classpathentry kind=\"lib\" path=\"{library}\"/>\
             <classpathentry kind=\"output\" path=\"bin\"/></classpath>"
        ),
    )
    .unwrap();
    let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
    java.language_servers.retain(|s| s.name == "jdtls");
    let server = &mut java.language_servers[0];
    if let Ok(bin) = std::env::var("OPENIDEA_TEST_JDTLS") {
        server.command = bin;
    }
    server.args.extend([
        "-data".into(),
        root.join("workspace").to_string_lossy().into_owned(),
        format!("--jvm-arg=-javaagent:{}", agent.display()),
    ]);
    let (mgr, _) = manager(&root, LanguageRegistry::from_configs(vec![java]));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("java"), 1, source);
    let expected: &[(&str, &[&str])] = &[
        ("User", &["getName()", "setName(String)", "getAge()", "setAge(int)", "User(String, int)", "builder()"]),
        ("UserBuilder", &["name(String)", "age(int)", "build()"]),
        ("Profile", &["Profile(String)", "getId()", "getName()", "setName(String)"]),
        ("Logged", &["log", "write()"]),
        ("PlainUser", &["PlainUser(String)", "getName()", "setName(String)"]),
    ];
    fn has_members(items: &[ide_core::OutlineItem], owner: &str, names: &[&str]) -> bool {
        items.iter().any(|item| {
            (item.name == owner && names.iter().all(|n| item.children.iter().any(|c| c.name == *n)))
                || has_members(&item.children, owner, names)
        })
    }
    retry("Lombok document symbols", Duration::from_secs(120), || async {
        let items = mgr.document_symbols(doc).await.ok().flatten()?;
        expected.iter().all(|(owner, names)| has_members(&items, owner, names)).then_some(())
    })
    .await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires jdtls on PATH and a compatible JDK"]
async fn intellij_java_formatter_preserves_manual_breaks_and_wraps_long_lines() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let source = include_str!("../fixtures/FormatterSample.input.java");
    let expected = include_str!("../fixtures/FormatterSample.intellij.java");
    let path = root.join("src/demo/FormatterSample.java");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, source).unwrap();
    let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
    java.language_servers.retain(|s| s.name == "jdtls");
    let server = &mut java.language_servers[0];
    if let Ok(bin) = std::env::var("OPENIDEA_TEST_JDTLS") {
        server.command = bin;
    }
    server.args.extend(["-data".into(), root.join("jdtls-workspace").to_string_lossy().into_owned()]);
    server.settings = Some(serde_json::json!({"java": {"autobuild": {"enabled": false}}}));
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![java]));
    mgr.set_config_hook(Box::new({
        let root = root.clone();
        move |cfg, _| {
            ide_lsp::jdtls::configure_source_paths(cfg, Some(vec!["src".into()]));
            let style = ide_core::editor_settings::LanguageCodeStyle {
                formatter: Some("intellij".into()),
                ..Default::default()
            };
            ide_lsp::jdtls::configure_formatter(cfg, Some(&style), &root, &root.join("data"), None).unwrap();
        }
    }));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("java"), 1, source);
    retry("jdtls ready", Duration::from_secs(120), || {
        let status = last_status(&events, "jdtls");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
            panic!("jdtls failed: {msg:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    let edits = mgr
        .format(
            doc,
            None,
            ide_lsp::types::FormatOptions {
                tab_size: 4,
                insert_spaces: true,
                on_save: false,
                tool: None,
                lsp_only: false,
                indent_chosen: false,
            },
        )
        .await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
    let mut document = ide_text::Document::new(source);
    document.apply_edits(&edits.unwrap()).unwrap();
    assert_eq!(document.text(), expected);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires jdtls on PATH and a compatible JDK"]
async fn java_formatter_follows_a_changed_hard_wrap_without_restart() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let line = r#"        convert(name, file.getAbsolutePath() + File.separator + name + ".json", target + File.separator + name + ".bin");"#;
    assert!((121..160).contains(&line.len()));
    let source = format!("class A {{\n    void f() {{\n{line}\n    }}\n}}\n");
    let path = root.join("src/A.java");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, &source).unwrap();
    let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
    java.language_servers.retain(|s| s.name == "jdtls");
    let server = &mut java.language_servers[0];
    if let Ok(bin) = std::env::var("OPENIDEA_TEST_JDTLS") {
        server.command = bin;
    }
    server.args.extend(["-data".into(), root.join("jdtls-workspace").to_string_lossy().into_owned()]);
    server.settings = Some(serde_json::json!({"java": {"autobuild": {"enabled": false}}}));
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![java]));
    let style = Arc::new(Mutex::new(ide_core::editor_settings::LanguageCodeStyle::default()));
    mgr.set_config_hook(Box::new({
        let (root, style) = (root.clone(), style.clone());
        move |cfg, _| {
            ide_lsp::jdtls::configure_source_paths(cfg, Some(vec!["src".into()]));
            ide_lsp::jdtls::configure_formatter(cfg, Some(&style.lock()), &root, &root.join("data"), None).unwrap();
        }
    }));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("java"), 1, &source);
    retry("jdtls ready", Duration::from_secs(120), || {
        let status = last_status(&events, "jdtls");
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    for formatter in [None, Some("intellij")] {
        for (columns, kept) in [(120, false), (160, true), (100, false), (200, true)] {
            {
                let mut style = style.lock();
                style.formatter = formatter.map(Into::into);
                style.hard_wrap_at = Some(columns);
            }
            mgr.reconfigure().await;
            retry(&format!("{formatter:?} wraps at {columns}"), Duration::from_secs(20), || async {
                let options = ide_lsp::types::FormatOptions {
                    tab_size: 4,
                    insert_spaces: true,
                    on_save: false,
                    tool: None,
                    lsp_only: false,
                    indent_chosen: false,
                };
                let edits = mgr.format(doc, None, options).await.ok()?;
                let mut document = ide_text::Document::new(&source);
                document.apply_edits(&edits).unwrap();
                (document.text().contains(line.trim()) == kept).then_some(())
            })
            .await;
        }
    }
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn missing_binary_is_reported_with_install_hint() {
    let dir = tempfile::tempdir().unwrap();
    let server = LanguageServerConfig {
        name: "nope-ls".into(),
        command: "openidea-definitely-not-installed-ls".into(),
        args: vec![],
        env: Default::default(),
        requires_env: Vec::new(),
        root_markers: vec![],
        require_root_marker: false,
        initialization_options: None,
        settings: None,
        install_hint: Some("npm i -g nope-ls".into()),
        connect: None,
        fallback: false,
        replaces: Vec::new(),
        dynamic_documents: false,
        language_id: None,
        joins: None,
        files: Vec::new(),
        features: Vec::new(),
        code_action_kinds: Vec::new(),
        max_java: None,
        launch_error: None,
        tsserver_project: false,
        tsserver_project_extras: Default::default(),
        resync_on_configuration: false,
        ignored_progress_token_prefixes: vec![],
        display_name: None,
        pinned: None,
    };
    let (mgr, events) = manager(dir.path(), LanguageRegistry::from_configs(vec![lang("nope", "nope", server)]));
    let path = dir.path().join("a.nope");
    mgr.did_open(DocId::next(), &path, &LanguageId::new("nope"), 1, "x");
    retry("missing status", Duration::from_secs(10), || {
        let s = last_status(&events, "nope-ls");
        async move { (s.as_ref().map(|s| s.0) == Some(ServerStatus::Missing)).then_some(()) }
    })
    .await;
    assert_eq!(last_status(&events, "nope-ls").unwrap().1.as_deref(), Some("npm i -g nope-ls"));
}

const MAIN_RS: &str = "struct Point {
    x: i32,
    y: i32,
}

/// Adds two numbers.
fn add(a: i32, b: i32) -> i32 {
    a + b
}

fn main() {
    let p = Point { x: 1, y: 2 };
    let s = add(p.x, p.y);
    println!(\"{s}\");
}
";

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires ty on PATH"]
async fn ty_python_end_to_end() {
    python_server_end_to_end("ty").await;
}

/// Pyright loads the workspace only after `workspace/didChangeConfiguration`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires pyright-langserver on PATH"]
async fn pyright_python_end_to_end() {
    python_server_end_to_end("pyright").await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires basedpyright on PATH"]
async fn basedpyright_python_end_to_end() {
    python_server_end_to_end("basedpyright").await;
}

/// Definition and diagnostics from `name` alone, in a project without configuration.
async fn python_server_end_to_end(name: &str) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let path = root.join("example.py");
    let source = "def greet(name: str) -> str:\n    return name\n\nresult = greet('Ada')\nbad: int = 'wrong'\n";
    std::fs::write(&path, source).unwrap();
    let mut python = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("python")).unwrap();
    python.language_servers.retain(|server| server.name == name);
    assert_eq!(python.language_servers.len(), 1);
    python.language_servers[0].fallback = false;
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![python]));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("python"), 1, source);
    retry(&format!("{name} ready"), Duration::from_secs(30), || {
        let status = last_status(&events, name);
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
            panic!("{name} failed: {msg:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    let defs = retry(&format!("{name} definition"), Duration::from_secs(30), || {
        let mgr = mgr.clone();
        async move { mgr.goto(doc, Pos::new(3, 10), GotoKind::Definition).await.ok().filter(|d| !d.is_empty()) }
    })
    .await;
    assert_eq!(defs[0].path, path);
    assert_eq!(defs[0].range.start.line, 0);
    retry(&format!("{name} diagnostics"), Duration::from_secs(30), || {
        let found = events.lock().iter().any(
            |event| matches!(event, IdeEvent::Diagnostics { source, items, .. } if source == name && !items.is_empty()),
        );
        async move { found.then_some(()) }
    })
    .await;
}

/// Ruff next to basedpyright in a project configured for Ruff: its lint
/// diagnostics, the only formatter and the only Organize Imports and Fix All.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires ruff and basedpyright on PATH"]
async fn ruff_next_to_basedpyright_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("pyproject.toml"), "[tool.ruff.lint]\nselect = [\"F\", \"I\"]\n").unwrap();
    let path = root.join("example.py");
    let source = "import sys\nimport os\n\nx  =  os.getcwd( )\n";
    std::fs::write(&path, source).unwrap();
    let mut python = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("python")).unwrap();
    python.language_servers.retain(|server| matches!(server.name.as_str(), "basedpyright" | "ruff"));
    assert_eq!(python.language_servers.len(), 2);
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![python]));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("python"), 1, source);
    for name in ["basedpyright", "ruff"] {
        retry(name, Duration::from_secs(60), || {
            let status = last_status(&events, name);
            if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
                panic!("{name} failed: {msg:?}");
            }
            async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
        })
        .await;
    }
    // F401 (`sys` unused) and I001 (unsorted imports).
    let codes = retry("ruff diagnostics", Duration::from_secs(30), || {
        let codes: Option<Vec<String>> = events.lock().iter().rev().find_map(|e| match e {
            IdeEvent::Diagnostics { source, items, .. } if source == "ruff" && !items.is_empty() => {
                Some(items.iter().filter_map(|d| d.code.clone()).collect())
            }
            _ => None,
        });
        async move { codes }
    })
    .await;
    assert!(codes.iter().any(|c| c == "F401") && codes.iter().any(|c| c == "I001"), "{codes:?}");

    let options = ide_lsp::types::FormatOptions {
        tab_size: 4,
        insert_spaces: true,
        on_save: false,
        tool: None,
        lsp_only: false,
        indent_chosen: false,
    };
    let edits = mgr.format(doc, None, options).await.unwrap();
    assert!(!edits.is_empty() && edits.iter().all(|e| e.range.start.line == 3), "{edits:?}");

    let whole = Range::new(Pos::new(0, 0), Pos::new(4, 0));
    for kind in ["source.organizeImports", "source.fixAll"] {
        let actions = mgr.code_actions(doc, whole, vec![kind.into()]).await.unwrap();
        let kinds: Vec<&str> = actions.iter().filter_map(|a| a.kind.as_deref()).collect();
        assert_eq!(kinds, [format!("{kind}.ruff")], "{actions:?}");
        let action = mgr.resolve_code_action(doc, actions[0].clone()).await.unwrap();
        let edit = action.edit.expect("an edit");
        assert!(!edited_lines(&edit, &path).is_empty(), "{edit:?}");
    }
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires pyrefly on PATH"]
async fn pyrefly_python_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let path = root.join("example.py");
    let source = "def greet(name: str) -> str:\n    return name\n\nresult = greet('Ada')\nbad: int = 'wrong'\n";
    std::fs::write(&path, source).unwrap();
    // Pyrefly only reports type errors in projects with a Pyrefly configuration.
    std::fs::write(root.join("pyrefly.toml"), "").unwrap();
    let mut python = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("python")).unwrap();
    python.language_servers.retain(|server| server.name == "pyrefly");
    assert_eq!(python.language_servers.len(), 1);
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![python]));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("python"), 1, source);
    retry("pyrefly ready", Duration::from_secs(30), || {
        let status = last_status(&events, "pyrefly");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
            panic!("pyrefly failed: {msg:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    let defs = retry("pyrefly definition", Duration::from_secs(30), || {
        let mgr = mgr.clone();
        async move { mgr.goto(doc, Pos::new(3, 10), GotoKind::Definition).await.ok().filter(|d| !d.is_empty()) }
    })
    .await;
    assert_eq!(defs[0].path, path);
    assert_eq!(defs[0].range.start.line, 0);
    retry("pyrefly diagnostics", Duration::from_secs(30), || {
        let found = events.lock().iter().any(
            |event| matches!(event, IdeEvent::Diagnostics { source, items, .. } if source == "pyrefly" && !items.is_empty()),
        );
        async move { found.then_some(()) }
    })
    .await;
}

/// gopls refuses whole-file semantic tokens over 100 KB (`maxFullFileSize`): the document is
/// answered by range instead, and a range of it has the tokens a small file gets in full.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires gopls"]
async fn gopls_large_file_semantic_tokens_by_range() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("go.mod"), "module demo\n\ngo 1.21\n").unwrap();
    let mut text = String::from("package main\n\ntype Point struct{ X, Y int }\n\n");
    let mut n = 0;
    while text.len() <= 110_000 {
        text.push_str(&format!("func f{n}(p Point) int {{\n\treturn p.X + p.Y\n}}\n\n"));
        n += 1;
    }
    let path = root.join("main.go");
    std::fs::write(&path, &text).unwrap();
    let go = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("go")).unwrap();
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![go]));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("go"), 1, &text);
    retry("gopls ready", Duration::from_secs(60), || {
        let s = last_status(&events, "gopls");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &s {
            panic!("gopls failed: {msg:?}");
        }
        async move { matches!(s, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;

    let whole = retry("semantic tokens", Duration::from_secs(60), || {
        let mgr = mgr.clone();
        async move { mgr.semantic_tokens(doc).await.ok().flatten() }
    })
    .await;
    assert!(whole.by_range && whole.data.is_empty());

    // Lines 4–6 of the middle function: `func fK(p Point) int { return p.X + p.Y }`.
    let first = (n / 2 * 4 + 4) as u32;
    let range = Range::new(Pos::new(first, 0), Pos::new(first + 2, 1));
    let tokens = mgr.semantic_tokens_range(doc, range, Default::default()).await.unwrap().unwrap();
    let types: Vec<&str> = tokens.data.chunks(5).map(|t| tokens.token_types[t[3] as usize].as_str()).collect();
    assert!(tokens.data.chunks(5).all(|t| (first..=first + 2).contains(&t[0])), "{:?}", tokens.data);
    for kind in ["function", "parameter", "type", "variable"] {
        assert!(types.contains(&kind), "{kind} missing from {types:?}");
    }
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires rust-analyzer"]
async fn rust_analyzer_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("Cargo.toml"), "[package]\nname = \"demo\"\nversion = \"0.1.0\"\nedition = \"2021\"\n")
        .unwrap();
    std::fs::create_dir_all(root.join("src")).unwrap();
    let main = root.join("src/main.rs");
    std::fs::write(&main, MAIN_RS).unwrap();

    // `OPENIDEA_TEST_RUST_ANALYZER` overrides the binary (e.g. when the rustup proxy
    // has no rust-analyzer component for the default toolchain).
    let mut rust = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("rust")).unwrap();
    if let Ok(bin) = std::env::var("OPENIDEA_TEST_RUST_ANALYZER") {
        rust.language_servers[0].command = bin;
    }
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![rust]));
    let doc = DocId::next();
    mgr.did_open(doc, &main, &LanguageId::new("rust"), 1, MAIN_RS);
    retry("rust-analyzer ready", Duration::from_secs(60), || {
        let s = last_status(&events, "rust-analyzer");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &s {
            panic!("rust-analyzer failed: {msg:?}");
        }
        async move { matches!(s, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    let servers = mgr.servers();
    assert_eq!(servers[0].root, root);

    // Hover over `add` in `add(p.x, p.y)` (line 12, col 12).
    let hover = retry("hover", Duration::from_secs(120), || {
        let mgr = mgr.clone();
        async move { mgr.hover(doc, Pos::new(12, 13), Default::default()).await.ok().flatten() }
    })
    .await;
    assert!(hover.contents.value.contains("fn add"), "{}", hover.contents.value);
    assert!(hover.contents.value.contains("Adds two numbers"));

    let defs = retry("definition", Duration::from_secs(60), || {
        let mgr = mgr.clone();
        async move { mgr.goto(doc, Pos::new(12, 13), GotoKind::Definition).await.ok().filter(|d| !d.is_empty()) }
    })
    .await;
    assert_eq!(defs[0].path, main);
    assert_eq!(defs[0].range.start.line, 6);

    // Type `p.` on a new line inside main and complete fields.
    let insert_at = Pos::new(13, 0);
    mgr.did_change(
        doc,
        2,
        &[AppliedChange { range: Range::point(insert_at), text: "    p.\n".into() }],
        &|| unreachable!(),
    );
    let list = retry("completion", Duration::from_secs(60), || {
        let mgr = mgr.clone();
        async move {
            let list = mgr.completion(doc, Pos::new(13, 6), Some(".".into()), Default::default()).await.ok()?;
            list.items.iter().any(|i| i.label == "x").then_some(list)
        }
    })
    .await;
    let x = list.items.iter().find(|i| i.label == "x").unwrap();
    assert_eq!(x.replace_range.map(|r| r.start), Some(Pos::new(13, 6)));
    let resolved = mgr.resolve_completion(doc, x.clone()).await.unwrap();
    assert_eq!(resolved.label, "x");

    let symbols = mgr.document_symbols(doc).await.unwrap().unwrap();
    assert!(symbols.iter().any(|s| s.name == "add"));
    let tokens = mgr.semantic_tokens(doc).await.unwrap().unwrap();
    assert!(!tokens.data.is_empty() && tokens.data.len() % 5 == 0);

    // Undo the edit. Asked for deltas from then on (rust-analyzer answers the first after an
    // edit in full, the next with edits), the tokens must match a fresh document's full answer.
    mgr.did_change(
        doc,
        3,
        &[AppliedChange { range: Range::new(insert_at, Pos::new(14, 0)), text: String::new() }],
        &|| unreachable!(),
    );
    let updated = mgr.semantic_tokens(doc).await.unwrap().unwrap();
    assert_eq!(mgr.semantic_tokens(doc).await.unwrap().unwrap().data, updated.data);
    mgr.did_close(doc);
    let fresh = DocId::next();
    mgr.did_open(fresh, &main, &LanguageId::new("rust"), 1, MAIN_RS);
    let full = mgr.semantic_tokens(fresh).await.unwrap().unwrap();
    assert_eq!(updated.data, full.data);
    assert_ne!(updated.data, tokens.data);

    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
    assert_eq!(last_status(&events, "rust-analyzer").unwrap().0, ServerStatus::Stopped);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires typescript-language-server"]
async fn typescript_language_server_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("tsconfig.json"), "{ \"compilerOptions\": { \"strict\": true } }").unwrap();
    let file = root.join("a.ts");
    let text =
        "export function greet(name: string): string {\n  return `hi ${name}`;\n}\nconst n: number = greet(\"x\");\n";
    std::fs::write(&file, text).unwrap();
    let server = LanguageServerConfig {
        name: "typescript-language-server".into(),
        command: "typescript-language-server".into(),
        args: vec!["--stdio".into()],
        env: Default::default(),
        requires_env: Vec::new(),
        root_markers: vec!["tsconfig.json".into()],
        require_root_marker: false,
        initialization_options: None,
        settings: None,
        install_hint: None,
        connect: None,
        fallback: false,
        replaces: Vec::new(),
        dynamic_documents: false,
        language_id: None,
        joins: None,
        files: Vec::new(),
        features: Vec::new(),
        code_action_kinds: Vec::new(),
        max_java: None,
        launch_error: None,
        tsserver_project: false,
        tsserver_project_extras: Default::default(),
        resync_on_configuration: false,
        ignored_progress_token_prefixes: vec![],
        display_name: None,
        pinned: None,
    };
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![lang("typescript", "ts", server)]));
    let doc = DocId::next();
    mgr.did_open(doc, &file, &LanguageId::new("typescript"), 1, text);

    let hover = retry("hover", Duration::from_secs(60), || {
        let mgr = mgr.clone();
        async move { mgr.hover(doc, Pos::new(3, 19), Default::default()).await.ok().flatten() }
    })
    .await;
    assert!(hover.contents.value.contains("greet"), "{}", hover.contents.value);

    let defs = mgr.goto(doc, Pos::new(3, 19), GotoKind::Definition).await.unwrap();
    assert_eq!(defs[0].path, file);
    assert_eq!(defs[0].range.start.line, 0);

    // Type error: string assigned to number.
    retry("diagnostics", Duration::from_secs(30), || {
        let found = events
            .lock()
            .iter()
            .any(|e| matches!(e, IdeEvent::Diagnostics { path, items, .. } if path == &file && !items.is_empty()));
        async move { found.then_some(()) }
    })
    .await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

const APP_VUE: &str = "<script setup lang=\"ts\">\nconst count: number = 1\n</script>\n\n<template>\n  <div>{{ count }}</div>\n</template>\n";

/// svelte-language-server from `tools`. The npm shim needs `node` on the launcher's `PATH`: start
/// the script with node itself.
fn svelte_server(tools: &Path) -> LanguageServerConfig {
    let mut server = npm_server(tools, "svelte-language-server", "svelteserver", None);
    server.command = std::env::var("OPENIDEA_TEST_NODE").unwrap_or_else(|_| "node".into());
    server
        .args
        .insert(0, tools.join("node_modules/svelte-language-server/bin/server.js").to_string_lossy().into_owned());
    server
}

fn npm_server(tools: &Path, name: &str, bin: &str, init: Option<serde_json::Value>) -> LanguageServerConfig {
    LanguageServerConfig {
        name: name.into(),
        // npm's extensionless scripts are for POSIX shells.
        command: tools
            .join("node_modules/.bin")
            .join(if cfg!(windows) { format!("{bin}.cmd") } else { bin.to_owned() })
            .to_string_lossy()
            .into_owned(),
        args: vec!["--stdio".into()],
        env: Default::default(),
        requires_env: Vec::new(),
        root_markers: vec!["package.json".into()],
        require_root_marker: false,
        initialization_options: init.map(|v| toml::Value::try_from(v).unwrap()),
        settings: None,
        install_hint: None,
        connect: None,
        fallback: false,
        replaces: Vec::new(),
        dynamic_documents: false,
        language_id: None,
        joins: None,
        files: Vec::new(),
        features: Vec::new(),
        code_action_kinds: Vec::new(),
        max_java: None,
        launch_error: None,
        tsserver_project: false,
        tsserver_project_extras: Default::default(),
        resync_on_configuration: false,
        ignored_progress_token_prefixes: vec![],
        display_name: None,
        pinned: None,
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires OPENIDEA_TEST_NPM_TOOLS (vtsls and typescript-language-server) and OPENIDEA_TEST_TS7 (native tsc)"]
async fn typescript_servers_distinguish_global_and_local_function_calls() {
    let tools = std::env::var_os("OPENIDEA_TEST_NPM_TOOLS").expect("set OPENIDEA_TEST_NPM_TOOLS");
    let tools = Path::new(&tools);
    let mut native = npm_server(tools, "typescript-7", "tsc", None);
    native.command = std::env::var("OPENIDEA_TEST_TS7").expect("set OPENIDEA_TEST_TS7");
    native.args.insert(0, "--lsp".into());

    let text = "function outer(x) { return x; }\nexport function run() {\n  function local() { return 1; }\n  return outer(local());\n}\n";
    for server in [
        native,
        npm_server(tools, "vtsls", "vtsls", None),
        npm_server(tools, "typescript-language-server", "typescript-language-server", None),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("package.json"), r#"{"type":"module"}"#).unwrap();
        std::fs::write(root.join("tsconfig.json"), r#"{"compilerOptions":{"allowJs":true}}"#).unwrap();
        let name = server.name.clone();
        let registry = LanguageRegistry::from_configs(vec![
            lang("typescript", "ts", server.clone()),
            lang("javascript", "js", server),
        ]);
        let (mgr, _) = manager(&root, registry);
        for (language, ext) in [("typescript", "ts"), ("javascript", "js")] {
            let file = root.join(format!("sample.{ext}"));
            std::fs::write(&file, text).unwrap();
            let doc = DocId::next();
            mgr.did_open(doc, &file, &LanguageId::new(language), 1, text);
            let tokens = retry(&format!("{name} {language} tokens"), Duration::from_secs(8), || async {
                mgr.semantic_tokens(doc).await.ok().flatten().filter(|t| !t.data.is_empty())
            })
            .await;
            let local = tokens.token_modifiers.iter().position(|m| m == "local").expect(&name);
            for (column, is_local) in [(9, false), (15, true)] {
                let token = tokens.data.as_chunks::<5>().0.iter().find(|t| t[0] == 3 && t[1] == column).unwrap();
                assert_eq!(tokens.token_types[token[3] as usize], "function", "{name} {language}");
                assert_eq!(token[4] & (1 << local) != 0, is_local, "{name} {language}:{column}");
            }
        }
        mgr.shutdown_all().await;
    }
}

/// Vue Language Server 3 in hybrid mode: its `tsserver/request`s go through the
/// client to vtsls with `@vue/typescript-plugin` (issue #25). Set
/// `OPENIDEA_TEST_NPM_TOOLS` to a dir with `npm i @vue/language-server typescript@6 @vtsls/language-server`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @vue/language-server and @vtsls/language-server (OPENIDEA_TEST_NPM_TOOLS)"]
async fn vue_hybrid_mode_end_to_end() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("package.json"), "{\"name\":\"app\",\"private\":true}").unwrap();
    std::fs::write(root.join("tsconfig.json"), "{\"compilerOptions\":{\"strict\":true},\"include\":[\"src/**/*\"]}")
        .unwrap();
    std::fs::create_dir_all(root.join("src")).unwrap();
    let file = root.join("src/App.vue");
    std::fs::write(&file, APP_VUE).unwrap();

    let plugin = serde_json::json!({ "vtsls": { "tsserver": { "globalPlugins": [{
        "name": "@vue/typescript-plugin",
        "location": tools.join("node_modules/@vue/language-server").to_string_lossy(),
        "languages": ["vue"],
        "configNamespace": "typescript",
        "enableForWorkspaceTypeScriptVersions": true,
    }] } } });
    for with_vtsls in [false, true] {
        let mut vue = lang("vue", "vue", npm_server(&tools, "vue-language-server", "vue-language-server", None));
        if with_vtsls {
            vue.language_servers.push(npm_server(&tools, "vtsls", "vtsls", Some(plugin.clone())));
        }
        let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![vue]));
        let doc = DocId::next();
        mgr.did_open(doc, &file, &LanguageId::new("vue"), 1, APP_VUE);
        // `count` in `{{ count }}`.
        let pos = Pos::new(5, 12);
        if with_vtsls {
            let hover = retry("hover", Duration::from_secs(90), || {
                let mgr = mgr.clone();
                async move { mgr.hover(doc, pos, Default::default()).await.ok().flatten() }
            })
            .await;
            assert!(hover.contents.value.contains("count: number"), "{}", hover.contents.value);
        }
        retry("vue-language-server ready", Duration::from_secs(30), || {
            let s = last_status(&events, "vue-language-server");
            async move { matches!(s, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
        })
        .await;
        // Every request of vue-language-server waits for a tsserver answer (the
        // project info); without vtsls it is `null` and the server falls back.
        let symbols = tokio::time::timeout(Duration::from_secs(20), mgr.document_symbols(doc)).await;
        assert!(matches!(symbols, Ok(Ok(_))), "vue-language-server did not answer: {symbols:?}");
        let crashed = matches!(last_status(&events, "vue-language-server"), Some((ServerStatus::Crashed, _)));
        assert!(!crashed, "{:?}", last_status(&events, "vue-language-server"));
        tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
    }
}

/// `typescript-svelte-plugin` in vtsls, registered by the settings hook from the Svelte server
/// tool: a TypeScript file's `.svelte` import goes to the component, with a tsconfig.json and
/// in a config-less project. Set `OPENIDEA_TEST_NPM_TOOLS` to a dir with
/// `npm i @vtsls/language-server typescript@6 svelte-language-server typescript-svelte-plugin svelte`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @vtsls/language-server, svelte-language-server and typescript-svelte-plugin (OPENIDEA_TEST_NPM_TOOLS)"]
async fn svelte_plugin_goes_from_typescript_to_components() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let svelteserver =
        tools.join("node_modules/.bin").join(if cfg!(windows) { "svelteserver.cmd" } else { "svelteserver" });
    let mut settings = ide_core::settings::Settings::default();
    settings.tools.insert(
        "svelteserver".into(),
        ide_core::settings::ToolSettings { path: svelteserver.to_string_lossy().into_owned() },
    );
    for with_tsconfig in [true, false] {
        // Below the tools dir: the plugin loads the project's `svelte` from there.
        let dir = tempfile::tempdir_in(&tools).unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(
            root.join("package.json"),
            r#"{"name":"app","private":true,"devDependencies":{"svelte":"^5.0.0"}}"#,
        )
        .unwrap();
        if with_tsconfig {
            std::fs::write(
                root.join("tsconfig.json"),
                r#"{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler"},"include":["src"]}"#,
            )
            .unwrap();
        }
        let app = root.join("src/App.svelte");
        std::fs::write(
            &app,
            "<script lang=\"ts\">\n  let { name }: { name: string } = $props();\n</script>\n\n<h1>Hello {name}!</h1>\n",
        )
        .unwrap();
        let main = root.join("src/main.ts");
        let text = "import { mount } from 'svelte';\nimport App from './App.svelte';\n\nexport const app = mount(App, { target: document.body, props: { name: 'world' } });\n";
        std::fs::write(&main, text).unwrap();

        let mut vtsls = npm_server(&tools, "vtsls", "vtsls", None);
        vtsls.tsserver_project = true;
        ide_sdk::apply::configure_server(&mut vtsls, &root, &root, &settings);
        let options = serde_json::to_value(&vtsls.initialization_options).unwrap();
        assert_eq!(
            options.pointer("/vtsls/tsserver/globalPlugins/0/name"),
            Some(&serde_json::json!("typescript-svelte-plugin")),
            "{options}"
        );
        assert_eq!(vtsls.tsserver_project_extras.extensions, ["svelte"]);
        let (mgr, _events) = manager(&root, LanguageRegistry::from_configs(vec![lang("typescript", "ts", vtsls)]));
        let doc = DocId::next();
        mgr.did_open(doc, &main, &LanguageId::new("typescript"), 1, text);
        // `App` in the import: the component, not the ambient `*.svelte` module declaration.
        let defs =
            retry(&format!("definition in App.svelte (tsconfig: {with_tsconfig})"), Duration::from_secs(90), || {
                let (mgr, app) = (mgr.clone(), app.clone());
                async move {
                    let defs = mgr.goto(doc, Pos::new(1, 8), GotoKind::Definition).await.ok()?;
                    defs.iter().any(|d| d.path == app).then_some(defs)
                }
            })
            .await;
        assert!(defs.iter().all(|d| d.path == app), "{defs:?}");
        tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
    }
}

/// The path-alias tsserver plugin (`ide-sdk/src/path-aliases.js`) on vtsls: a Vite alias the
/// tsconfig doesn't define resolves, completes and isn't reported; one it defines keeps the
/// tsconfig's target. Set `OPENIDEA_TEST_NPM_TOOLS` to a dir with `npm i @vtsls/language-server typescript@6`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @vtsls/language-server (OPENIDEA_TEST_NPM_TOOLS)"]
async fn bundler_path_aliases_resolve_below_tsconfig_paths() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let slash = |p: &Path| p.to_string_lossy().replace('\\', "/");
    for dir in ["src", "own", "plugin/node_modules/openidea-path-aliases"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    // What the settings hook writes for `alias: { '@': path.resolve(__dirname, 'src') }`.
    let plugin = root.join("plugin/node_modules/openidea-path-aliases");
    std::fs::write(plugin.join("index.js"), include_str!("../../../ide-sdk/src/path-aliases.js")).unwrap();
    let src = slash(&root.join("src"));
    let paths = serde_json::json!({ slash(&root): { "@": [src], "@/*": [format!("{src}/*")] } });
    std::fs::write(plugin.join("paths.json"), paths.to_string()).unwrap();
    std::fs::write(root.join("package.json"), "{\"name\":\"app\",\"private\":true}").unwrap();
    let tsconfig = |paths: &str| {
        format!(
            "{{\"compilerOptions\":{{\"strict\":true,\"module\":\"ESNext\",\"moduleResolution\":\"Bundler\"{paths}}},\"include\":[\"src\"]}}"
        )
    };
    std::fs::write(root.join("tsconfig.json"), tsconfig("")).unwrap();
    std::fs::write(root.join("src/a.ts"), "export const answer = 42;\n").unwrap();
    std::fs::write(root.join("own/a.ts"), "export const answer = 1;\n").unwrap();
    let main = root.join("src/main.ts");
    let text = "import { answer } from '@/a';\nimport '@/';\nconst n: number = answer + '';\n";
    std::fs::write(&main, text).unwrap();
    let init = serde_json::json!({ "vtsls": { "tsserver": { "globalPlugins": [{
        "name": "openidea-path-aliases",
        "location": root.join("plugin").to_string_lossy(),
        "enableForWorkspaceTypeScriptVersions": true,
    }] } } });
    let ts = || lang("typescript", "ts", npm_server(&tools, "vtsls", "vtsls", Some(init.clone())));

    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![ts()]));
    let doc = DocId::next();
    mgr.did_open(doc, &main, &LanguageId::new("typescript"), 1, text);
    let defs = retry("definition through the alias", Duration::from_secs(90), || {
        let mgr = mgr.clone();
        let a = root.join("src/a.ts");
        // The syntax server answers with the import itself until the project is loaded.
        async move {
            mgr.goto(doc, Pos::new(0, 10), GotoKind::Definition).await.ok().filter(|d| d.iter().any(|d| d.path == a))
        }
    })
    .await;
    assert_eq!(defs.len(), 1);
    retry("path completion after @/", Duration::from_secs(30), || {
        let mgr = mgr.clone();
        async move {
            let list = mgr.completion(doc, Pos::new(1, 10), Some("/".into()), Default::default()).await.ok()?;
            list.items.iter().any(|i| i.label == "a" || i.label == "a.ts").then_some(())
        }
    })
    .await;
    // The deliberate type error is reported; the aliased import is not.
    let diagnostics = retry("diagnostics", Duration::from_secs(30), || {
        let found = events.lock().iter().rev().find_map(|e| match e {
            IdeEvent::Diagnostics { path, items, .. } if path == &main && !items.is_empty() => Some(items.clone()),
            _ => None,
        });
        async move { found }
    })
    .await;
    assert!(diagnostics.iter().all(|d| !d.message.contains("Cannot find module")), "{diagnostics:?}");
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();

    // The tsconfig's own `@/*` wins.
    std::fs::write(root.join("tsconfig.json"), tsconfig(",\"paths\":{\"@/*\":[\"./own/*\"]}")).unwrap();
    let (mgr, _events) = manager(&root, LanguageRegistry::from_configs(vec![ts()]));
    let doc = DocId::next();
    mgr.did_open(doc, &main, &LanguageId::new("typescript"), 1, text);
    let defs = retry("definition through the tsconfig paths", Duration::from_secs(90), || {
        let mgr = mgr.clone();
        let own = root.join("own/a.ts");
        async move {
            mgr.goto(doc, Pos::new(0, 10), GotoKind::Definition).await.ok().filter(|d| d.iter().any(|d| d.path == own))
        }
    })
    .await;
    assert_eq!(defs.len(), 1);
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// JavaScript and TypeScript inlay hints with the bundled vtsls settings (#7326), as in WebStorm:
/// parameter names at literal and function arguments only, and inferred variable types. Set
/// `OPENIDEA_TEST_NPM_TOOLS` to a dir with `npm i @vtsls/language-server@0.3.0 typescript@6`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @vtsls/language-server and typescript@6 (OPENIDEA_TEST_NPM_TOOLS)"]
async fn vtsls_parameter_hints_follow_webstorm() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    std::fs::write(root.join("package.json"), "{\"name\":\"app\",\"private\":true}").unwrap();
    let text = "function run(task: () => void, count: number, label?: string) {}\n\
                const n = 2;\n\
                run(function () {}, 2);\n\
                run(() => {}, n, 'x');\n\
                const total = n * 2;\n";
    std::fs::write(root.join("main.ts"), text).unwrap();
    let bundled = LanguageRegistry::load(None).unwrap();
    let bundled = bundled.get(&LanguageId::new("typescript")).unwrap().language_servers;
    let bundled = bundled.iter().find(|s| s.name == "vtsls").unwrap();
    let mut server = npm_server(&tools, "vtsls", "vtsls", None);
    server.initialization_options = bundled.initialization_options.clone();
    server.tsserver_project = true;
    let (mgr, _events) = manager(&root, LanguageRegistry::from_configs(vec![lang("typescript", "ts", server)]));
    let doc = DocId::next();
    mgr.did_open(doc, &root.join("main.ts"), &LanguageId::new("typescript"), 1, text);
    let range = Range::new(Pos::new(0, 0), Pos::new(5, 0));
    let hints = retry("inlay hints", Duration::from_secs(90), || {
        let mgr = mgr.clone();
        async move { mgr.inlay_hints(doc, range).await.ok().filter(|h| !h.is_empty()) }
    })
    .await;
    let mut labels: Vec<_> = hints.iter().map(|h| (h.position.line, h.label.trim().to_owned())).collect();
    labels.sort();
    // `run(function () {}, 2)`: both; `run(() => {}, n, 'x')`: not `count:` before the variable.
    assert_eq!(
        labels,
        [(2, "count:".into()), (2, "task:".into()), (3, "label:".into()), (3, "task:".into()), (4, ": number".into()),],
        "{hints:?}"
    );
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// Script libraries in a JavaScript project without a config file: a contributed `.d.ts` declares
/// a global, files share theirs on request, an edited library is read again, and clearing takes
/// everything back. Set `OPENIDEA_TEST_NPM_TOOLS` to a dir with
/// `npm i @vtsls/language-server@0.3.0 typescript@6`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @vtsls/language-server and typescript@6 (OPENIDEA_TEST_NPM_TOOLS)"]
async fn vtsls_script_libraries_reach_configless_projects() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    let (root, library) = (base.join("project"), base.join("types/host.d.ts"));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(library.parent().unwrap()).unwrap();
    std::fs::write(&library, "declare const HostApp: { start(): number };\n").unwrap();
    std::fs::write(root.join("util.js"), "function sharedHelper() { return 1; }\n").unwrap();
    let text = "HostApp;\nsharedHelper;\ndocument;\n";
    std::fs::write(root.join("main.js"), text).unwrap();
    let bundled = LanguageRegistry::load(None).unwrap();
    let bundled = bundled.get(&LanguageId::new("javascript")).unwrap().language_servers;
    let bundled = bundled.iter().find(|s| s.name == "vtsls").unwrap();
    let mut server = npm_server(&tools, "vtsls", "vtsls", None);
    server.initialization_options = bundled.initialization_options.clone();
    server.tsserver_project = true;
    let (mgr, _events) = manager(&root, LanguageRegistry::from_configs(vec![lang("javascript", "js", server)]));
    let doc = DocId::next();
    mgr.did_open(doc, &root.join("main.js"), &LanguageId::new("javascript"), 1, text);
    let hover = |line: u32| {
        let mgr = mgr.clone();
        async move {
            let hover = mgr.hover(doc, Pos::new(line, 2), Default::default()).await.ok()??;
            // An unknown name is `any`.
            Some(format!("{hover:?}")).filter(|h| !h.contains("typescript\\nany\\n"))
        }
    };
    let wait = Duration::from_secs(60);
    let absent =
        |line: u32| retry("no declaration", wait, move || async move { hover(line).await.is_none().then_some(()) });
    retry("the DOM of a plain project", wait, || hover(2)).await;
    absent(0).await;
    absent(1).await;

    let libraries = ide_lsp::ScriptLibraries {
        files: vec![library.clone()],
        lib: vec![ide_lsp::script_lib_file("ES2020").unwrap()],
        shared_globals: true,
    };
    mgr.set_script_libraries("test", libraries);
    let shown = retry("the library's global", wait, || hover(0)).await;
    assert!(shown.contains("start(): number"), "{shown}");
    retry("another file's global", wait, || hover(1)).await;
    absent(2).await;

    // Replaced in one step, as plugins write files; tsserver watches its root files itself.
    let edited = library.with_extension("tmp");
    std::fs::write(&edited, "declare const HostApp: { restart(): string };\n").unwrap();
    std::fs::rename(&edited, &library).unwrap();
    retry("the edited library", wait, || async { hover(0).await.filter(|h| h.contains("restart(): string")) }).await;

    mgr.set_script_libraries("test", Default::default());
    retry("the DOM again", wait, || hover(2)).await;
    absent(0).await;
    absent(1).await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// vtsls' own commands (#6922): Go to Source Definition opens a library's JavaScript instead
/// of its `.d.ts`, Go to Project Configuration and Open TS Server Log answer with
/// `window/showDocument`, JSDoc `{@link}` in hovers is a `file://…#L1,1` link, and Move to File
/// suggests the project's files and moves a function with its imports in one applied edit. Set
/// `OPENIDEA_TEST_NPM_TOOLS` to a dir with `npm i @vtsls/language-server@0.3.0 typescript@6`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @vtsls/language-server and typescript@6 (OPENIDEA_TEST_NPM_TOOLS)"]
async fn vtsls_commands_open_sources_configs_logs_and_move_to_file() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    for dir in ["src", "node_modules/greeting"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let files = [
        ("package.json", "{\"name\":\"app\",\"private\":true}"),
        ("tsconfig.json", "{\"files\":[],\"references\":[{\"path\":\"./src/tsconfig.app.json\"}]}"),
        (
            "src/tsconfig.app.json",
            "{\"compilerOptions\":{\"strict\":true,\"composite\":true,\"module\":\"ESNext\",\"moduleResolution\":\"Bundler\"},\"include\":[\"./**/*.ts\"]}",
        ),
        (
            "node_modules/greeting/package.json",
            "{\"name\":\"greeting\",\"main\":\"index.js\",\"types\":\"index.d.ts\"}",
        ),
        ("node_modules/greeting/index.d.ts", "export declare function shout(s: string): string;\n"),
        ("node_modules/greeting/index.js", "export function shout(s) {\n  return s.toUpperCase();\n}\n"),
        (
            "src/main.ts",
            "import { shout } from \"greeting\";\nimport { greet, Greeter } from \"./util\";\n\n/** Uses {@link Greeter} to say hello. */\nexport function hello(name: string) {\n  return shout(greet(name));\n}\n\nexport const g = new Greeter();\n",
        ),
        (
            "src/util.ts",
            "export class Greeter {\n  greet(name: string) {\n    return `Hello, ${name}`;\n  }\n}\n\nexport function greet(name: string) {\n  return new Greeter().greet(name);\n}\n",
        ),
        ("src/strings.ts", "export const upper = (s: string) => s.toUpperCase();\n"),
        ("src/app.ts", "import { greet } from \"./util\";\n\nconsole.log(greet(\"app\"));\n"),
    ];
    for (path, text) in files {
        std::fs::write(root.join(path), text).unwrap();
    }
    // The IDE's settings hook: Move to File on, a TypeScript 6 lib, the log on.
    let init = serde_json::json!({
        "vtsls": { "enableMoveToFileCodeAction": true, "autoUseWorkspaceTsdk": true },
        "typescript": {
            "tsdk": tools.join("node_modules/typescript/lib").to_string_lossy(),
            "tsserver": { "log": "verbose" },
        },
    });
    let ts = lang("typescript", "ts", npm_server(&tools, "vtsls", "vtsls", Some(init)));
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![ts]));
    let applied: Arc<Mutex<Vec<ide_core::WorkspaceEdit>>> = Arc::default();
    mgr.set_apply_edit_hook(Box::new({
        let applied = applied.clone();
        move |edit| {
            applied.lock().push(edit);
            true
        }
    }));
    let open = |path: &str| {
        let doc = DocId::next();
        let file = root.join(path);
        mgr.did_open(doc, &file, &LanguageId::new("typescript"), 1, &std::fs::read_to_string(&file).unwrap());
        doc
    };
    let (main, util) = (open("src/main.ts"), open("src/util.ts"));

    // `shout`: Go to Declaration is the `.d.ts`, Go to Source Definition the `.js`.
    let at = Pos::new(0, 10);
    // The syntax server answers with the import itself until the project is loaded.
    let dts = |d: &ide_core::Location| d.path.to_string_lossy().ends_with("greeting/index.d.ts");
    let declaration = retry("declaration", Duration::from_secs(90), || {
        let mgr = mgr.clone();
        async move { mgr.goto(main, at, GotoKind::Definition).await.ok().filter(|d| d.iter().any(dts)) }
    })
    .await;
    assert!(declaration.iter().all(dts), "{declaration:?}");
    let source = mgr.source_definition(main, at, Default::default()).await.unwrap();
    assert_eq!(source.len(), 1, "{source:?}");
    assert_eq!(*source[0].path, *root.join("node_modules/greeting/index.js"));
    assert_eq!(source[0].range.start, Pos::new(0, 16));

    let shown = |events: &Events, suffix: &str| {
        events
            .lock()
            .iter()
            .any(|e| matches!(e, IdeEvent::LspShowDocument { path: Some(path), .. } if path.to_string_lossy().ends_with(suffix)))
    };
    mgr.open_typescript_file(main, ide_lsp::types::TypeScriptFile::ProjectConfig).await.unwrap();
    retry("tsconfig.app.json shown", Duration::from_secs(10), || {
        let found = shown(&events, "src/tsconfig.app.json").then_some(());
        async move { found }
    })
    .await;
    mgr.open_typescript_file(main, ide_lsp::types::TypeScriptFile::ServerLog).await.unwrap();
    retry("tsserver.log shown", Duration::from_secs(10), || {
        let found = shown(&events, "tsserver.log").then_some(());
        async move { found }
    })
    .await;

    let hover = mgr.hover(main, Pos::new(4, 17), Default::default()).await.unwrap();
    let hover = format!("{hover:?}");
    assert!(hover.contains("src/util.ts#L1%2C1"), "{hover}");

    // Move to File on `greet`: tsserver suggests the other files, the move updates the importers.
    let caret = Pos::new(6, 16);
    let actions = mgr.code_actions(util, Range::new(caret, caret), vec!["refactor.move".into()]).await.unwrap();
    let command = actions
        .iter()
        .find_map(|a| a.command.clone().filter(|c| c.command == "_typescript.moveToFileRefactoring"))
        .unwrap_or_else(|| panic!("no Move to File: {actions:?}"));
    let targets = mgr.move_to_file_targets(util, command.clone(), Default::default()).await.unwrap();
    let strings = root.join("src/strings.ts");
    assert!(targets.contains(&strings) && targets.contains(&root.join("src/app.ts")), "{targets:?}");
    let mut moving = command;
    moving.arguments.push(serde_json::json!(strings));
    mgr.execute_command(util, moving).await.unwrap();
    let edits = applied.lock().clone();
    assert_eq!(edits.len(), 1, "{edits:?}");
    let edit = format!("{:?}", edits[0]);
    for file in ["src/util.ts", "src/strings.ts", "src/app.ts", "src/main.ts"] {
        assert!(edit.contains(&*root.join(file).to_string_lossy()), "{file}: {edit}");
    }
    assert!(edit.contains("export function greet(name: string)"), "{edit}");
    assert!(edit.contains("import { greet } from \\\"./strings\\\""), "{edit}");
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// CSS Modules Kit (`@css-modules-kit/ts-plugin`) on vtsls, which serves the `.module.css`
/// files too (`languages: ["css"]`): definition and completion from TSX, references and rename
/// from the stylesheet (#6071), with the settings hook's own plugin configuration. Exactly the
/// IDE's copy loads, once: also when the project has the package in its `node_modules`, and when
/// its tsconfig declares it in `compilerOptions.plugins` (#6336's probe location leaves it out,
/// and tsserver resolves the declared name from the global plugin's location). Set
/// `OPENIDEA_TEST_NPM_TOOLS` to a dir with `npm i @vtsls/language-server typescript@6 @css-modules-kit/ts-plugin@1.4.2`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @vtsls/language-server and @css-modules-kit/ts-plugin (OPENIDEA_TEST_NPM_TOOLS)"]
async fn css_modules_kit_navigates_between_tsx_and_module_css() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    // (the project has its own package, its tsconfig declares the plugin)
    for (project_copy, declared) in [(false, false), (true, false), (true, true)] {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("package.json"), "{\"name\":\"app\",\"private\":true}").unwrap();
        if project_copy {
            // Says so in every file if it is ever loaded.
            let package = root.join("node_modules/@css-modules-kit/ts-plugin");
            std::fs::create_dir_all(&package).unwrap();
            std::fs::write(package.join("package.json"), r#"{"name":"@css-modules-kit/ts-plugin","version":"0.0.1"}"#)
                .unwrap();
            std::fs::write(package.join("index.js"), DIAGNOSTIC_PLUGIN.replace("NAME", "'the project copy'")).unwrap();
        }
        let plugins = if declared { r#", "plugins": [{ "name": "@css-modules-kit/ts-plugin" }]"# } else { "" };
        std::fs::write(
            root.join("tsconfig.json"),
            format!(
                "{{\n  // JSON with comments\n  \"compilerOptions\": {{ \"strict\": true, \"jsx\": \"preserve\", \"module\": \"ESNext\", \"moduleResolution\": \"Bundler\"{plugins} }},\n  \"include\": [\"src\"],\n  \"cmkOptions\": {{ \"enabled\": true }}\n}}\n"
            ),
        )
        .unwrap();
        let css_path = root.join("src/Button.module.css");
        let css = ".button { color: red; }\n.label { color: blue; }\n";
        std::fs::write(&css_path, css).unwrap();
        let tsx_path = root.join("src/Button.tsx");
        let tsx =
            "import styles from './Button.module.css';\nexport const a = styles.button;\nexport const b = styles.";
        std::fs::write(&tsx_path, tsx).unwrap();
        let mut vtsls = npm_server(&tools, "vtsls", "vtsls", None);
        vtsls.tsserver_project = true;
        assert!(ide_sdk::apply::configure_css_modules(&mut vtsls, &root, Some(&tools)));
        let data = tempfile::tempdir().unwrap();
        // The plugin is the IDE's global one: no probe location for it.
        assert!(!ide_sdk::apply::configure_tsconfig_plugins(&mut vtsls, &root, data.path()));
        let registry = LanguageRegistry::from_configs(vec![
            lang("typescriptreact", "tsx", vtsls.clone()),
            lang("css", "css", vtsls),
        ]);
        let (mgr, events) = manager(&root, registry);
        let tsx_doc = DocId::next();
        mgr.did_open(tsx_doc, &tsx_path, &LanguageId::new("typescriptreact"), 1, tsx);
        let css_doc = DocId::next();
        mgr.did_open(css_doc, &css_path, &LanguageId::new("css"), 1, css);
        assert_eq!(mgr.servers().iter().filter(|s| s.name == "vtsls").count(), 1, "one vtsls for both");
        let case = format!("project copy: {project_copy}, declared: {declared}");

        // `styles.button` → `.button`.
        let defs = retry("definition in the stylesheet", Duration::from_secs(90), || {
            let (mgr, css_path) = (mgr.clone(), css_path.clone());
            async move {
                let defs = mgr.goto(tsx_doc, Pos::new(1, 26), GotoKind::Definition).await.ok()?;
                defs.iter().any(|d| d.path == css_path).then_some(defs)
            }
        })
        .await;
        assert_eq!(defs.len(), 1, "{case}: {defs:?}");
        assert_eq!((defs[0].range.start.line, defs[0].range.start.col), (0, 1), "{case}");
        let list = retry("class name completion", Duration::from_secs(30), || {
            let mgr = mgr.clone();
            async move {
                let list = mgr.completion(tsx_doc, Pos::new(2, 24), Some(".".into()), Default::default()).await.ok()?;
                list.items.iter().any(|i| i.label == "label").then_some(list)
            }
        })
        .await;
        let labels: Vec<&str> =
            list.items.iter().map(|i| i.label.as_str()).filter(|l| ["button", "label"].contains(l)).collect();
        assert_eq!(labels.len(), 2, "{case}: each class once, {labels:?}");

        // `.button` in the stylesheet → its use in the component, once.
        let refs = retry("references from the stylesheet", Duration::from_secs(30), || {
            let (mgr, tsx_path) = (mgr.clone(), tsx_path.clone());
            async move {
                let refs = mgr
                    .references_streaming(css_doc, Pos::new(0, 3), false, true, false, Default::default(), None)
                    .await
                    .ok()?;
                Some(refs.locations).filter(|l| l.iter().any(|l| l.path == tsx_path))
            }
        })
        .await;
        assert_eq!(refs.len(), 1, "{case}: {refs:?}");
        assert_eq!((refs[0].path.to_path_buf(), refs[0].range.start.line), (tsx_path.clone(), 1), "{case}");
        let renamed = mgr.rename(css_doc, Pos::new(0, 3), "primary".into(), Default::default()).await.unwrap().edit;
        assert_eq!(edited_lines(&renamed, &css_path), [0], "{case}");
        assert_eq!(edited_lines(&renamed, &tsx_path), [1], "{case}");
        // The component's diagnostics are in: the plugins have run on it.
        retry("diagnostics of the component", Duration::from_secs(30), || {
            let found =
                events.lock().iter().any(|e| matches!(e, IdeEvent::Diagnostics { path, .. } if path == &tsx_path));
            async move { found.then_some(()) }
        })
        .await;
        let project_copy_loaded = events.lock().iter().any(|e| {
            matches!(e, IdeEvent::Diagnostics { items, .. } if items.iter().any(|d| d.message.contains("the project copy")))
        });
        assert!(!project_copy_loaded, "{case}");
        tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
    }
}

/// `@styled/typescript-styled-plugin` on vtsls: CSS diagnostics, completion and hover inside
/// styled-components and emotion templates (#6900), with the settings hook's own plugin
/// configuration. A tsconfig that declares the plugin too still gets one copy: each
/// diagnostic shows once. Set `OPENIDEA_TEST_NPM_TOOLS` to a dir with
/// `npm i @vtsls/language-server typescript@6 @styled/typescript-styled-plugin@1.1.1`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @vtsls/language-server and @styled/typescript-styled-plugin (OPENIDEA_TEST_NPM_TOOLS)"]
async fn styled_plugin_checks_and_completes_css_in_templates() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    // (library, its import and tag, the tsconfig declares the plugin)
    let cases = [
        ("styled-components", "import styled from 'styled-components';", "styled.div", false),
        ("@emotion/styled", "import styled from '@emotion/styled';", "styled.div", true),
        ("@emotion/react", "import { css } from '@emotion/react';", "css", false),
    ];
    for (library, import, tag, declared) in cases {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("package.json"), format!(r#"{{"name":"app","dependencies":{{"{library}":"*"}}}}"#))
            .unwrap();
        let plugins = if declared { r#", "plugins": [{ "name": "@styled/typescript-styled-plugin" }]"# } else { "" };
        std::fs::write(
            root.join("tsconfig.json"),
            format!(r#"{{ "compilerOptions": {{ "strict": true, "module": "ESNext", "moduleResolution": "Bundler"{plugins} }}, "include": ["src"] }}"#),
        )
        .unwrap();
        // The library itself isn't installed: the plugin goes by the tag name.
        let types = "declare module 'styled-components' { const styled: any; export default styled; }\n\
                     declare module '@emotion/styled' { const styled: any; export default styled; }\n\
                     declare module '@emotion/react' { export const css: any; }\n";
        std::fs::write(root.join("src/libs.d.ts"), types).unwrap();
        let path = root.join("src/box.ts");
        let text = format!("{import}\nexport const box = {tag}`\n  color: blue;\n  colr: red;\n  justify-con\n`;\n");
        std::fs::write(&path, &text).unwrap();
        let mut vtsls = npm_server(&tools, "vtsls", "vtsls", None);
        vtsls.tsserver_project = true;
        assert!(ide_sdk::apply::configure_styled(&mut vtsls, &root, Some(&tools)));
        let data = tempfile::tempdir().unwrap();
        assert!(!ide_sdk::apply::configure_tsconfig_plugins(&mut vtsls, &root, data.path()));
        let registry = LanguageRegistry::from_configs(vec![lang("typescript", "ts", vtsls)]);
        let (mgr, events) = manager(&root, registry);
        let doc = DocId::next();
        mgr.did_open(doc, &path, &LanguageId::new("typescript"), 1, &text);
        let case = format!("{library}, declared: {declared}");

        let unknown = retry("unknown property diagnostic", Duration::from_secs(90), || {
            let found = events.lock().iter().rev().find_map(|e| match e {
                IdeEvent::Diagnostics { path: p, items, .. } if p == &path => Some(
                    items.iter().filter(|d| d.message.contains("Unknown property: 'colr'")).map(|d| d.range).collect(),
                ),
                _ => None,
            });
            async move { found.filter(|v: &Vec<_>| !v.is_empty()) }
        })
        .await;
        assert_eq!(unknown.len(), 1, "{case}: one copy of the plugin, {unknown:?}");
        assert_eq!(unknown[0].start.line, 3, "{case}");
        let list = retry("CSS property completion", Duration::from_secs(30), || {
            let mgr = mgr.clone();
            async move {
                let list = mgr.completion(doc, Pos::new(4, 13), None, Default::default()).await.ok()?;
                list.items.iter().any(|i| i.label == "justify-content").then_some(list)
            }
        })
        .await;
        assert!(list.items.iter().any(|i| i.label == "justify-items"), "{case}");
        let hover = retry("CSS property hover", Duration::from_secs(30), || {
            let mgr = mgr.clone();
            async move { mgr.hover(doc, Pos::new(2, 4), Default::default()).await.ok().flatten() }
        })
        .await;
        assert!(hover.contents.value.to_lowercase().contains("color"), "{case}: {}", hover.contents.value);
        tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
    }
}

const MDX_BUTTON: &str =
    "export function Button(props: { label: string }) {\n  return <button>{props.label}</button>;\n}\n";
const MDX_DOC: &str = "import { Button } from \"./Button\"\n\nexport const count = 2\n\n# Hello\n\n<Button label=\"hi\" />\n\n<Button label={count} />\n\n{count.toFixed()}\n";

/// The MDX Language Server with the `typescript.tsdk` the launcher adds. Set
/// `OPENIDEA_TEST_NPM_TOOLS` to a dir with `npm i @mdx-js/language-server
/// typescript@6 @types/react`; the project is created inside it, so that it
/// resolves the React types.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @mdx-js/language-server, typescript and @types/react (OPENIDEA_TEST_NPM_TOOLS)"]
async fn mdx_language_server_end_to_end() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir_in(&tools).unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(
        root.join("tsconfig.json"),
        "{\"compilerOptions\":{\"strict\":true,\"jsx\":\"react-jsx\",\"moduleResolution\":\"bundler\",\"module\":\"esnext\"},\"mdx\":{\"checkMdx\":true}}",
    )
    .unwrap();
    let (button, file) = (root.join("Button.tsx"), root.join("doc.mdx"));
    std::fs::write(&button, MDX_BUTTON).unwrap();
    std::fs::write(&file, MDX_DOC).unwrap();

    let mut mdx = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("mdx")).unwrap();
    let server = &mut mdx.language_servers[0];
    server.command = tools.join("node_modules/.bin/mdx-language-server").to_string_lossy().into_owned();
    let tsdk = tools.join("node_modules/typescript/lib").to_string_lossy().into_owned();
    server.initialization_options.as_mut().unwrap()["typescript"]
        .as_table_mut()
        .unwrap()
        .insert("tsdk".into(), toml::Value::String(tsdk));
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![mdx]));
    let doc = DocId::next();
    mgr.did_open(doc, &file, &LanguageId::new("mdx"), 1, MDX_DOC);

    // `Button` in `<Button label="hi" />`.
    let hover = retry("hover", Duration::from_secs(90), || {
        let mgr = mgr.clone();
        async move { mgr.hover(doc, Pos::new(6, 3), Default::default()).await.ok().flatten() }
    })
    .await;
    assert!(hover.contents.value.contains("label: string"), "{}", hover.contents.value);
    let defs = mgr.goto(doc, Pos::new(6, 3), GotoKind::Definition).await.unwrap();
    assert!(defs.iter().any(|d| d.path == button), "{defs:?}");

    // Members of `count` inside `{…}`, and the imported component in JSX.
    for (pos, label) in [(Pos::new(10, 7), "toFixed"), (Pos::new(6, 3), "Button")] {
        retry(label, Duration::from_secs(30), || {
            let mgr = mgr.clone();
            async move {
                let list = mgr.completion(doc, pos, None, Default::default()).await.ok()?;
                list.items.iter().any(|i| i.label == label).then_some(())
            }
        })
        .await;
    }

    // Markdown headings come from the server too (marksman skips `.mdx` by default).
    let symbols = mgr.document_symbols(doc).await.unwrap().unwrap();
    assert!(symbols.iter().any(|s| s.name.contains("Hello")), "{symbols:?}");

    // `label={count}`: number is not assignable to string.
    retry("prop type error", Duration::from_secs(60), || {
        let found = events.lock().iter().any(|e| {
            matches!(e, IdeEvent::Diagnostics { path, items, .. }
                if path == &file && items.iter().any(|d| d.range.start.line == 8 && d.message.contains("string")))
        });
        async move { found.then_some(()) }
    })
    .await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// A tsserver plugin reporting `from <name>` at the start of every file.
const DIAGNOSTIC_PLUGIN: &str = "module.exports = () => ({ create(info) {\n  const ls = info.languageService;\n  const proxy = Object.create(null);\n  for (const k of Object.keys(ls)) proxy[k] = (...a) => ls[k](...a);\n  proxy.getSemanticDiagnostics = (f) => [...ls.getSemanticDiagnostics(f), { file: ls.getProgram().getSourceFile(f), start: 0, length: 1, messageText: 'from ' + NAME, category: 1, code: 99001 }];\n  return proxy;\n} });\n";

/// tsconfig `compilerOptions.plugins` load from the project's `node_modules` with vtsls' own
/// TypeScript through the probe location `configure_tsconfig_plugins` writes (#6336); one that
/// isn't installed is skipped, and the IDE's global plugins keep loading their own copies,
/// also when the project has a package of the same name. Set `OPENIDEA_TEST_NPM_TOOLS` to a
/// dir with `npm i @vtsls/language-server typescript@5`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @vtsls/language-server (OPENIDEA_TEST_NPM_TOOLS)"]
async fn tsconfig_plugins_load_from_the_project_with_the_bundled_typescript() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    // Outside the project: a probe location resolves plugins from its ancestors' node_modules too.
    let ide = tempfile::tempdir().unwrap();
    let ide = ide_core::canonicalize(ide.path()).unwrap();
    let plugin = |dir: &Path, name: &str, says: &str| {
        let dir = dir.join("node_modules").join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.js"), DIAGNOSTIC_PLUGIN.replace("NAME", &format!("'{says}'"))).unwrap();
    };
    plugin(&root, "project-plugin", "project-plugin");
    plugin(&root, "global-plugin", "the project's global-plugin");
    plugin(&ide, "global-plugin", "global-plugin");
    std::fs::write(root.join("package.json"), "{\"name\":\"app\",\"private\":true}").unwrap();
    let plugins = r#"[{"name":"not-installed"},{"name":"project-plugin"}]"#;
    std::fs::write(root.join("tsconfig.json"), format!("{{\"compilerOptions\":{{\"plugins\":{plugins}}}}}")).unwrap();
    let main = root.join("main.ts");
    let text = "export const n: number = 1;\n";
    std::fs::write(&main, text).unwrap();
    let global = serde_json::json!({ "vtsls": { "tsserver": { "globalPlugins": [{
        "name": "global-plugin",
        "location": ide.to_string_lossy(),
        "enableForWorkspaceTypeScriptVersions": true,
    }] } } });

    for configured in [false, true] {
        let mut server = npm_server(&tools, "vtsls", "vtsls", Some(global.clone()));
        server.tsserver_project = true;
        if configured {
            assert!(ide_sdk::apply::configure_tsconfig_plugins(&mut server, &root, &ide.join("data")));
        }
        let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![lang("typescript", "ts", server)]));
        let doc = DocId::next();
        mgr.did_open(doc, &main, &LanguageId::new("typescript"), 1, text);
        let mut messages = retry("the plugins' diagnostics", Duration::from_secs(90), || {
            let found = events.lock().iter().rev().find_map(|e| match e {
                IdeEvent::Diagnostics { path, items, .. } if path == &main && !items.is_empty() => {
                    Some(items.iter().map(|d| d.message.clone()).collect::<Vec<_>>())
                }
                _ => None,
            });
            async move { found }
        })
        .await;
        messages.sort();
        let expected: &[&str] =
            if configured { &["from global-plugin", "from project-plugin"] } else { &["from global-plugin"] };
        assert_eq!(messages, expected);
        let crashed = matches!(last_status(&events, "vtsls"), Some((ServerStatus::Crashed, _)));
        assert!(!crashed, "{:?}", last_status(&events, "vtsls"));
        tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
    }
}

const NG_APP_TS: &str = "import { Component } from '@angular/core';\n\n@Component({\n  selector: 'app-root',\n  templateUrl: './app.html',\n})\nexport class App {\n  title = 'demo';\n}\n";
const NG_APP_HTML: &str = "<h1>{{ title }}</h1>\n<p>{{ missing }}</p>\n";
const NG_INLINE_TS: &str = "import { Component } from '@angular/core';\n\n@Component({\n  selector: 'app-inline',\n  template: `<b>{{ count }}</b>`,\n})\nexport class Inline {\n  count = 1;\n}\n";

/// The lines `edit` changes in `path`, in order.
fn edited_lines(edit: &ide_core::WorkspaceEdit, path: &Path) -> Vec<u32> {
    let mut lines: Vec<u32> = edit
        .files
        .iter()
        .filter_map(|f| match f {
            ide_core::FileEdit::Edit { path: p, edits, .. } if p.to_path_buf() == path => {
                Some(edits.iter().map(|e| e.range.start.line))
            }
            _ => None,
        })
        .flatten()
        .collect();
    lines.sort();
    lines
}

/// The Angular Language Server next to vtsls, in an external and an inline
/// template. Set `OPENIDEA_TEST_NPM_TOOLS` to a dir with `npm i
/// @angular/language-server @vtsls/language-server @angular/core @angular/common
/// @angular/compiler rxjs`; the project is created inside it, so that it
/// resolves `@angular/core`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @angular/language-server, @vtsls/language-server and @angular/core (OPENIDEA_TEST_NPM_TOOLS)"]
async fn angular_language_server_end_to_end() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir_in(&tools).unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::write(root.join("angular.json"), "{\"version\":1,\"projects\":{}}").unwrap();
    std::fs::write(
        root.join("tsconfig.json"),
        "{\"compilerOptions\":{\"strict\":true},\"angularCompilerOptions\":{\"strictTemplates\":true},\"include\":[\"src/**/*.ts\"]}",
    )
    .unwrap();
    std::fs::create_dir_all(root.join("src/app")).unwrap();
    let app_ts = root.join("src/app/app.ts");
    let app_html = root.join("src/app/app.html");
    let inline_ts = root.join("src/app/inline.ts");
    for (path, text) in [(&app_ts, NG_APP_TS), (&app_html, NG_APP_HTML), (&inline_ts, NG_INLINE_TS)] {
        std::fs::write(path, text).unwrap();
    }

    // The built-in definitions, with vtsls and the Angular server, and the probe
    // locations the settings hook adds.
    let builtin = LanguageRegistry::load(None).unwrap();
    let probes = tools.join("node_modules/@angular/language-server").to_string_lossy().into_owned();
    let languages = ["typescript", "html"].map(|id| {
        let mut cfg = builtin.get(&LanguageId::new(id)).unwrap();
        cfg.language_servers.retain(|s| s.name == "angular-language-server" || s.name == "vtsls");
        for server in &mut cfg.language_servers {
            let bin = if server.name == "vtsls" { "vtsls" } else { "ngserver" };
            server.command = tools.join("node_modules/.bin").join(bin).to_string_lossy().into_owned();
        }
        let server = cfg.language_servers.iter_mut().find(|s| s.name == "angular-language-server").unwrap();
        server.args.extend(["--ngProbeLocations".into(), probes.clone(), "--tsProbeLocations".into(), probes.clone()]);
        cfg
    });
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(languages.to_vec()));
    let (html, ts, inline) = (DocId::next(), DocId::next(), DocId::next());
    mgr.did_open(ts, &app_ts, &LanguageId::new("typescript"), 1, NG_APP_TS);
    mgr.did_open(html, &app_html, &LanguageId::new("html"), 1, NG_APP_HTML);
    mgr.did_open(inline, &inline_ts, &LanguageId::new("typescript"), 1, NG_INLINE_TS);

    // `title` in `{{ title }}`.
    let hover = retry("hover", Duration::from_secs(90), || {
        let mgr = mgr.clone();
        async move { mgr.hover(html, Pos::new(0, 8), Default::default()).await.ok().flatten() }
    })
    .await;
    assert!(hover.contents.value.contains("title"), "{}", hover.contents.value);
    let defs = mgr.goto(html, Pos::new(0, 8), GotoKind::Definition).await.unwrap();
    assert_eq!(defs[0].path, app_ts);
    assert_eq!(defs[0].range.start.line, 7);

    // `missing` is no member of `App`.
    retry("template diagnostics", Duration::from_secs(60), || {
        let found = events
            .lock()
            .iter()
            .any(|e| matches!(e, IdeEvent::Diagnostics { path, items, .. } if path == &app_html && !items.is_empty()));
        async move { found.then_some(()) }
    })
    .await;

    // `count` in the inline template, which vtsls can't rename: renamed there
    // and in the class.
    let count = Pos::new(4, 20);
    let range = mgr.prepare_rename(inline, count).await.unwrap();
    assert_eq!(range, Some(Range::new(Pos::new(4, 19), Pos::new(4, 24))));
    let edit = mgr.rename(inline, count, "total".into(), Default::default()).await.unwrap().edit;
    assert_eq!(edited_lines(&edit, &inline_ts), [4, 7], "{edit:?}");

    // `title` in the class, which both servers rename: vtsls's edit and the
    // template's from the Angular server.
    let title = Pos::new(7, 3);
    let edit = mgr.rename(ts, title, "heading".into(), Default::default()).await.unwrap().edit;
    assert_eq!((edited_lines(&edit, &app_ts), edited_lines(&edit, &app_html)), (vec![7], vec![0]), "{edit:?}");
    // Its usage in the template, the declaration left out, from either file.
    for (doc, pos) in [(ts, title), (html, Pos::new(0, 8))] {
        let refs = mgr.references_streaming(doc, pos, false, false, true, Default::default(), None).await.unwrap();
        let found: Vec<(std::path::PathBuf, u32)> =
            refs.locations.iter().map(|l| (l.path.to_path_buf(), l.range.start.line)).collect();
        assert_eq!(found, [(app_html.clone(), 0)]);
    }
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// The Tailwind CSS server on `fixtures/tailwind-app` (Tailwind 4, `@theme` colours), with
/// the built-in definitions: class completion in JSX and `@apply`, hover with the generated
/// CSS, and the class conflict warning. Set `OPENIDEA_TEST_NPM_TOOLS` to a dir with
/// `npm i @tailwindcss/language-server`; the fixture's own `tailwindcss` isn't needed.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires @tailwindcss/language-server (OPENIDEA_TEST_NPM_TOOLS)"]
async fn tailwindcss_language_server_end_to_end() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/tailwind-app");
    for file in ["package.json", "index.html", "src/app.css", "src/App.tsx"] {
        std::fs::create_dir_all(root.join(file).parent().unwrap()).unwrap();
        std::fs::copy(fixture.join(file), root.join(file)).unwrap();
    }
    let builtin = LanguageRegistry::load(None).unwrap();
    let languages = ["typescriptreact", "css"].map(|id| {
        let mut cfg = builtin.get(&LanguageId::new(id)).unwrap();
        cfg.language_servers.retain(|s| s.name == "tailwindcss-language-server");
        let bin = tools.join("node_modules/.bin/tailwindcss-language-server");
        cfg.language_servers[0].command = bin.to_string_lossy().into_owned();
        cfg
    });
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(languages.to_vec()));
    let (tsx, css) = (DocId::next(), DocId::next());
    let tsx_path = root.join("src/App.tsx");
    let css_path = root.join("src/app.css");
    let tsx_text = std::fs::read_to_string(&tsx_path).unwrap();
    let css_text = std::fs::read_to_string(&css_path).unwrap();
    mgr.did_open(tsx, &tsx_path, &LanguageId::new("typescriptreact"), 1, &tsx_text);
    mgr.did_open(css, &css_path, &LanguageId::new("css"), 1, &css_text);
    let at = |text: &str, needle: &str, offset: usize| {
        let (line, l) = text.lines().enumerate().find(|(_, l)| l.contains(needle)).unwrap();
        Pos::new(line as u32, (l.find(needle).unwrap() + offset) as u32)
    };

    // The project's own `@theme` colour, in `className` and after `@apply`.
    let in_class = at(&tsx_text, "className=\"flex flex-col", "className=\"".len());
    let in_apply = at(&css_text, "@apply rounded-md", "@apply ".len());
    for (doc, pos) in [(tsx, in_class), (css, in_apply)] {
        retry("class completion", Duration::from_secs(60), || {
            let mgr = mgr.clone();
            async move {
                let list = mgr.completion(doc, pos, None, Default::default()).await.ok()?;
                list.items.iter().any(|i| i.label == "bg-brand-500").then_some(())
            }
        })
        .await;
    }
    let hover = mgr.hover(tsx, at(&tsx_text, "bg-white", 1), Default::default()).await.unwrap().unwrap();
    assert!(hover.contents.value.contains("background-color"), "{}", hover.contents.value);
    let hover = mgr.hover(tsx, at(&tsx_text, "text-brand-700", 1), Default::default()).await.unwrap().unwrap();
    assert!(hover.contents.value.contains("--color-brand-700"), "{}", hover.contents.value);

    // `flex block`: both set `display`.
    retry("class conflict", Duration::from_secs(30), || {
        let found = events.lock().iter().any(|e| {
            matches!(e, IdeEvent::Diagnostics { path, items, .. }
                if path.ends_with("src/App.tsx")
                    && items.iter().any(|d| d.message.contains("applies the same CSS properties")))
        });
        async move { found.then_some(()) }
    })
    .await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// A notebook's code cells on basedpyright and Ruff (LSP 3.17 notebook sync): names flow from
/// earlier cells, IPython magics parse, and locations and diagnostics name the cells.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires ruff and basedpyright on PATH"]
async fn basedpyright_and_ruff_serve_notebook_cells() {
    use ide_lsp::{NotebookCell, cell_uri};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let root = dunce::simplified(&root).to_path_buf();
    std::fs::write(root.join("pyproject.toml"), "[tool.ruff.lint]\nselect = [\"F\"]\n").unwrap();
    let path = root.join("analysis.ipynb");
    std::fs::write(&path, "{}").unwrap();
    let mut python = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("python")).unwrap();
    python.language_servers.retain(|server| matches!(server.name.as_str(), "basedpyright" | "ruff"));
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![python]));
    let cell = |id: &str, source: &str| NotebookCell { id: id.into(), source: source.into() };
    let first = "import os\nimport sys\n\ndef area(r: float) -> float:\n    return 3.14 * r * r\n";
    let second = "%matplotlib inline\nsize: int = area(2)\nos.pa";
    mgr.sync_notebook(&path, &LanguageId::new("python"), &[cell("first", first), cell("second", second)]);
    for name in ["basedpyright", "ruff"] {
        retry(name, Duration::from_secs(60), || {
            let status = last_status(&events, name);
            if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
                panic!("{name} failed: {msg:?}");
            }
            async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
        })
        .await;
    }
    let docs = mgr.notebook_cells(&path);
    let b = docs[1].doc;
    let (a_uri, b_uri) = (cell_uri(&path, "first"), cell_uri(&path, "second"));
    assert_eq!((docs[0].uri.as_str(), docs[1].uri.as_str()), (a_uri.as_str(), b_uri.as_str()));

    // `os`, imported in the first cell, completes in the second.
    let labels = retry("completion in a cell", Duration::from_secs(30), || {
        let mgr = mgr.clone();
        async move {
            let list = mgr.completion(b, Pos::new(2, 5), Some(".".into()), Default::default()).await.ok()?;
            let labels: Vec<String> = list.items.into_iter().map(|i| i.label).collect();
            labels.iter().any(|l| l == "path").then_some(labels)
        }
    })
    .await;
    assert!(labels.iter().any(|l| l == "path"), "{labels:?}");

    let hover = mgr.hover(b, Pos::new(1, 13), Default::default()).await.unwrap().expect("hover on `area`");
    assert!(
        hover.contents.value.contains("area") && hover.contents.value.contains("float"),
        "{}",
        hover.contents.value
    );

    let defs = mgr.goto(b, Pos::new(1, 13), GotoKind::Definition).await.unwrap();
    assert_eq!(defs.len(), 1, "{defs:?}");
    assert_eq!((defs[0].path.to_path_buf(), defs[0].range.start.line), (std::path::PathBuf::from(&a_uri), 3));

    let diagnostics = |source: &'static str, uri: String| {
        let events = events.clone();
        move || {
            let items = events.lock().iter().rev().find_map(|e| match e {
                IdeEvent::Diagnostics { path, source: s, items } if s == source && path.0 == Path::new(&uri) => {
                    Some(items.clone())
                }
                _ => None,
            });
            async move { items.filter(|items| !items.is_empty()) }
        }
    };
    // `float` is not assignable to `int`; the magic on line 0 is no error.
    let typed =
        retry("basedpyright cell diagnostics", Duration::from_secs(30), diagnostics("basedpyright", b_uri)).await;
    assert!(typed.iter().any(|d| d.range.start.line == 1), "{typed:?}");
    assert!(typed.iter().all(|d| d.range.start.line != 0), "{typed:?}");
    // F401: `sys` is unused.
    let linted = retry("ruff cell diagnostics", Duration::from_secs(30), diagnostics("ruff", a_uri)).await;
    assert!(linted.iter().any(|d| d.code.as_deref() == Some("F401") && d.range.start.line == 1), "{linted:?}");

    // An edit reaches both servers: the error is fixed.
    let fixed = "%matplotlib inline\nsize: float = area(2)\nos.path";
    mgr.sync_notebook(&path, &LanguageId::new("python"), &[cell("first", first), cell("second", fixed)]);
    retry("diagnostics after the fix", Duration::from_secs(30), || {
        let uri = cell_uri(&path, "second");
        let clear = events.lock().iter().rev().find_map(|e| match e {
            IdeEvent::Diagnostics { path, source, items } if source == "basedpyright" && path.0 == Path::new(&uri) => {
                Some(items.is_empty())
            }
            _ => None,
        });
        async move { (clear == Some(true)).then_some(()) }
    })
    .await;
    mgr.close_notebook(&path);
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// Pull Members Up through Phoxite's own requests: the real server moves a method to
/// the parent class in another file.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires phoxite-lsp on PATH (or OPENIDEA_TEST_PHOXITE_LSP)"]
async fn phoxite_pulls_a_member_up_end_to_end() {
    use ide_core::FileEdit;
    use ide_lsp::types::{HierarchyChoice, HierarchyRefactoring};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::create_dir(root.join("src")).unwrap();
    std::fs::write(root.join("composer.json"), r#"{"autoload":{"psr-4":{"App\\":"src/"}}}"#).unwrap();
    let animal = root.join("src").join("Animal.php");
    std::fs::write(&animal, "<?php\n\nnamespace App;\n\nclass Animal\n{\n}\n").unwrap();
    let path = root.join("src").join("Dog.php");
    let source = "<?php\n\nnamespace App;\n\nclass Dog extends Animal\n{\n    public function bark(): string\n    {\n        return 'woof';\n    }\n}\n";
    std::fs::write(&path, source).unwrap();
    let mut php = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("php")).unwrap();
    php.language_servers.retain(|s| s.name == "phoxite");
    assert_eq!(php.language_servers.len(), 1);
    php.language_servers[0].fallback = false;
    if let Ok(bin) = std::env::var("OPENIDEA_TEST_PHOXITE_LSP") {
        php.language_servers[0].command = bin;
    }
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![php]));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("php"), 1, source);
    retry("phoxite ready", Duration::from_secs(30), || {
        let status = last_status(&events, "phoxite");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
            panic!("phoxite failed: {msg:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    // On `bark`; the parent is known once the project is indexed.
    let at = Pos::new(6, 22);
    let info = retry("the movable members", Duration::from_secs(60), || {
        let mgr = mgr.clone();
        async move { mgr.hierarchy_members(doc, at, HierarchyRefactoring::PullUp, Default::default()).await.ok() }
    })
    .await;
    assert_eq!(info.class_name, "Dog");
    assert_eq!(
        info.targets.iter().map(|t| t.qualified_name.trim_start_matches('\\')).collect::<Vec<_>>(),
        ["App\\Animal"]
    );
    let bark = info.members.iter().find(|m| m.label.starts_with("bark")).expect("bark is movable");
    assert!(bark.selected, "{bark:?}");
    let choices = vec![HierarchyChoice { id: bark.id.clone(), make_abstract: false }];
    let done = mgr
        .hierarchy_refactor(
            doc,
            at,
            HierarchyRefactoring::PullUp,
            Some(info.targets[0].id.clone()),
            choices,
            Default::default(),
        )
        .await
        .unwrap();
    let edit = done.edit.expect("an edit");
    let mut edited: Vec<_> = edit
        .files
        .iter()
        .filter_map(|f| match f {
            FileEdit::Edit { path, edits, .. } if !edits.is_empty() => path.0.file_name()?.to_str().map(str::to_owned),
            _ => None,
        })
        .collect();
    edited.sort();
    assert_eq!(edited, ["Animal.php", "Dog.php"], "the method leaves Dog and arrives in Animal");
    // Outside any class the server refuses with `RequestFailed`: the reason reaches the user.
    let refused = mgr.hierarchy_members(doc, Pos::new(0, 0), HierarchyRefactoring::PullUp, Default::default()).await;
    let refused = refused.unwrap_err();
    assert_eq!(refused.kind, ide_core::error::ErrorKind::InvalidInput, "{refused:?}");
    assert!(!refused.message.is_empty() && !refused.message.starts_with("phoxite:"), "{refused:?}");
    mgr.shutdown_all().await;
}

/// In a Drupal project Phoxite registers for the YAML files of its modules: it is sent a
/// `*.services.yml`, and answers there, though no YAML server is asked to.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires phoxite-lsp (OPENIDEA_TEST_PHOXITE_LSP) and its fixtures (OPENIDEA_TEST_PHOXITE_FIXTURES)"]
async fn phoxite_reads_the_yaml_of_a_drupal_project_it_registers_for() {
    let fixtures = std::env::var("OPENIDEA_TEST_PHOXITE_FIXTURES").expect("OPENIDEA_TEST_PHOXITE_FIXTURES");
    let root = Path::new(&fixtures).join("drupal-app").canonicalize().unwrap();
    let root = dunce::simplified(&root).to_path_buf();
    let registry = LanguageRegistry::load(None).unwrap();
    let mut php = registry.get(&LanguageId::new("php")).unwrap();
    php.language_servers.retain(|s| s.name == "phoxite");
    assert!(php.language_servers[0].dynamic_documents);
    if let Ok(bin) = std::env::var("OPENIDEA_TEST_PHOXITE_LSP") {
        php.language_servers[0].command = bin;
    }
    let mut yaml = registry.get(&LanguageId::new("yaml")).unwrap();
    yaml.language_servers.clear();
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![php, yaml]));
    let open = |relative: &str, language: &str| {
        let path = root.join(relative);
        let doc = DocId::next();
        mgr.did_open(doc, &path, &LanguageId::new(language), 1, &std::fs::read_to_string(&path).unwrap());
        doc
    };
    let services = open("modules/shop/shop.services.yml", "yaml");
    open("modules/shop/src/Catalog.php", "php");
    retry("phoxite ready", Duration::from_secs(30), || {
        let status = last_status(&events, "phoxite");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
            panic!("phoxite failed: {msg:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    // On `Prices` in `class: Drupal\shop\Prices`, once the project is indexed and found to be Drupal's.
    let defs = retry("the service's class", Duration::from_secs(90), || {
        let mgr = mgr.clone();
        async move { mgr.goto(services, Pos::new(5, 26), GotoKind::Definition).await.ok().filter(|d| !d.is_empty()) }
    })
    .await;
    assert_eq!(Path::new(&*defs[0].path).file_name().unwrap(), "Prices.php", "{defs:?}");
    mgr.shutdown_all().await;
}

/// Phoxite as the project's PHP server also reads its Twig templates: a template opened
/// before any PHP file starts it, as a `twig` document, and it answers there.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires phoxite-lsp on PATH (or OPENIDEA_TEST_PHOXITE_LSP)"]
async fn phoxite_serves_the_twig_templates_of_the_project_it_serves_php_in() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::create_dir_all(root.join("templates/blog")).unwrap();
    std::fs::write(root.join("composer.json"), r#"{"require":{"symfony/framework-bundle":"^7.0"}}"#).unwrap();
    let base = root.join("templates").join("base.html.twig");
    std::fs::write(&base, "<main>{% block body %}{% endblock %}</main>\n").unwrap();
    let path = root.join("templates").join("blog").join("show.html.twig");
    let source = "{% extends 'base.html.twig' %}\n{% block body %}<h1>{{ title }}</h1>{% endblock %}\n";
    std::fs::write(&path, source).unwrap();
    let registry = LanguageRegistry::load(None).unwrap();
    let twig = registry.detect(&path, None);
    assert_eq!(twig.as_str(), "twig");
    // Phoxite alone, as when the other PHP servers are not installed.
    let languages = ["php", "twig"].map(|id| {
        let mut language = registry.get(&LanguageId::new(id)).unwrap();
        language.language_servers.retain(|s| s.name == "phoxite");
        assert_eq!(language.language_servers.len(), 1, "{id}");
        if let Ok(bin) = std::env::var("OPENIDEA_TEST_PHOXITE_LSP") {
            language.language_servers[0].command = bin;
        }
        language
    });
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(languages.to_vec()));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &twig, 1, source);
    retry("phoxite ready", Duration::from_secs(30), || {
        let status = last_status(&events, "phoxite");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
            panic!("phoxite failed: {msg:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    // On `base.html.twig` in `extends`.
    let defs = retry("the extended template", Duration::from_secs(60), || {
        let mgr = mgr.clone();
        async move { mgr.goto(doc, Pos::new(0, 15), GotoKind::Definition).await.ok().filter(|d| !d.is_empty()) }
    })
    .await;
    assert_eq!(Path::new(&*defs[0].path).file_name(), base.file_name(), "{defs:?}");
    mgr.shutdown_all().await;
}

/// Intelephense serves a Blade view as the PHP document it knows: it starts for one opened
/// before any PHP file, and answers there.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires intelephense on PATH"]
async fn intelephense_reads_a_blade_view_as_php() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let root = dunce::simplified(&root).to_path_buf();
    std::fs::create_dir_all(root.join("resources/views")).unwrap();
    std::fs::write(root.join("composer.json"), "{}").unwrap();
    let path = root.join("resources").join("views").join("home.blade.php");
    let source = "<?php function greet(string $name): string { return $name; } ?>
<p><?= greet('a') ?></p>
";
    std::fs::write(&path, source).unwrap();
    let registry = LanguageRegistry::load(None).unwrap();
    let blade = registry.detect(&path, None);
    assert_eq!(blade.as_str(), "blade");
    let mut language = registry.get(&blade).unwrap();
    language.language_servers.retain(|s| s.name == "intelephense");
    assert_eq!(language.language_servers[0].language_id.as_deref(), Some("php"));
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![language]));
    let doc = DocId::next();
    mgr.did_open(doc, &path, &blade, 1, source);
    retry("intelephense ready", Duration::from_secs(30), || {
        let status = last_status(&events, "intelephense");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
            panic!("intelephense failed: {msg:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;
    // On the `greet` call in the PHP echo tag: Blade's own `{{ }}` is markup to it.
    let defs = retry("the function", Duration::from_secs(60), || {
        let mgr = mgr.clone();
        async move { mgr.goto(doc, Pos::new(1, 8), GotoKind::Definition).await.ok().filter(|d| !d.is_empty()) }
    })
    .await;
    assert_eq!(defs[0].range.start.line, 0, "{defs:?}");
    mgr.shutdown_all().await;
}

/// jdtls keeps building incrementally even though the IDE's Java build compiles what runs:
/// its build is what reports an API change in one Maven module in the files of the modules
/// that use it, open or not. With `java.autobuild.enabled: false` (and
/// `validateAllOpenBuffersOnChanges`), neither updates.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires jdtls on PATH (or OPENIDEA_TEST_JDTLS) and a compatible JDK"]
async fn jdtls_build_reports_cross_module_errors_in_open_and_closed_files() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap().join("project");
    let write = |rel: &str, text: &str| {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    };
    let parent = r#"<parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent>"#;
    write(
        "pom.xml",
        r#"<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging><modules><module>lib</module><module>app</module></modules><properties><maven.compiler.release>11</maven.compiler.release></properties></project>"#,
    );
    write(
        "lib/pom.xml",
        &format!("<project><modelVersion>4.0.0</modelVersion>{parent}<artifactId>lib</artifactId></project>"),
    );
    write(
        "app/pom.xml",
        &format!(
            "<project><modelVersion>4.0.0</modelVersion>{parent}<artifactId>app</artifactId><dependencies><dependency><groupId>t</groupId><artifactId>lib</artifactId><version>1</version></dependency></dependencies></project>"
        ),
    );
    let lib_source = "package l;\npublic class L { public static String name() { return \"lib\"; } }\n";
    let app_source = "package a;\npublic class A { String s = l.L.name(); }\n";
    let lib = write("lib/src/main/java/l/L.java", lib_source);
    let app = write("app/src/main/java/a/A.java", app_source);
    let closed = write("app/src/main/java/a/B.java", "package a;\nclass B { String s = l.L.name(); }\n");
    let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
    java.language_servers.retain(|s| s.name == "jdtls");
    let server = &mut java.language_servers[0];
    if let Ok(bin) = std::env::var("OPENIDEA_TEST_JDTLS") {
        server.command = bin;
    }
    server.args.extend(["-data".into(), dir.path().join("jdtls-data").to_string_lossy().into_owned()]);
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![java]));
    let (lib_doc, app_doc) = (DocId::next(), DocId::next());
    mgr.did_open(lib_doc, &lib, &LanguageId::new("java"), 1, lib_source);
    mgr.did_open(app_doc, &app, &LanguageId::new("java"), 1, app_source);
    let errors = |path: &Path| {
        events.lock().iter().rev().find_map(|e| match e {
            IdeEvent::Diagnostics { path: p, items, .. } if p.0 == path => Some(
                items
                    .iter()
                    .filter(|d| d.severity == ide_core::Severity::Error)
                    .map(|d| d.message.clone())
                    .collect::<Vec<_>>(),
            ),
            _ => None,
        })
    };
    // The import resolves `lib` from source: the open editor of `app` has no errors.
    retry("app imported", Duration::from_secs(300), || {
        let status = last_status(&events, "jdtls");
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, message)) = &status {
            panic!("jdtls failed: {message:?}");
        }
        let clean = errors(&app).is_some_and(|e| e.is_empty());
        let mgr = mgr.clone();
        let app = app.clone();
        async move {
            let cp =
                tokio::time::timeout(Duration::from_secs(10), mgr.java_classpath(&app, false, &Default::default()))
                    .await
                    .ok()?
                    .ok()?;
            (clean && cp.class_paths.iter().any(|p| p.contains("/lib/"))).then_some(())
        }
    })
    .await;
    // Rename the method in the editor of `lib`, and save.
    let renamed = lib_source.replace("name()", "title()");
    let line = lib_source.lines().nth(1).unwrap();
    mgr.did_change(
        lib_doc,
        2,
        &[AppliedChange {
            range: Range::new(Pos::new(1, 0), Pos::new(1, line.len() as u32)),
            text: renamed.lines().nth(1).unwrap().to_owned(),
        }],
        &|| renamed.clone(),
    );
    std::fs::write(&lib, &renamed).unwrap();
    mgr.did_save(lib_doc, &renamed);
    retry("the open editor of app reports the removed method", Duration::from_secs(120), || {
        let found = errors(&app).is_some_and(|e| e.iter().any(|m| m.contains("name()")));
        async move { found.then_some(()) }
    })
    .await;
    retry("the closed file of app reports it too", Duration::from_secs(60), || {
        let found = errors(&closed).is_some_and(|e| e.iter().any(|m| m.contains("name()")));
        async move { found.then_some(()) }
    })
    .await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// Indented Sass through the built-in `sass` definition: completion, Go to
/// Declaration and hover across `@use`, and syntax errors as diagnostics.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires some-sass-language-server on PATH"]
async fn some_sass_indented_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let theme = root.join("_theme.sass");
    std::fs::write(
        &theme,
        "/// Brand colour\n$brand: #336699\n\n/// Rounded corners\n@mixin rounded($r: 4px)\n  border-radius: $r\n",
    )
    .unwrap();
    let main = root.join("main.sass");
    let source = "@use \"theme\"\n\n.button\n  color: theme.$brand\n  +theme.rounded(2px)\n";
    std::fs::write(&main, source).unwrap();
    let sass = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("sass")).unwrap();
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![sass]));
    let doc = DocId::next();
    mgr.did_open(doc, &main, &LanguageId::new("sass"), 1, source);
    let name = "some-sass-language-server";
    retry("some-sass ready", Duration::from_secs(30), || {
        let status = last_status(&events, name);
        if let Some((ServerStatus::Crashed | ServerStatus::Missing | ServerStatus::Misconfigured, msg)) = &status {
            panic!("some-sass failed: {msg:?}");
        }
        async move { matches!(status, Some((ServerStatus::Ready | ServerStatus::Busy, _))).then_some(()) }
    })
    .await;

    // `theme.$brand` and the `+theme.rounded` mixin, both in `_theme.sass`.
    for (pos, line) in [(Pos::new(3, 17), 1), (Pos::new(4, 10), 4)] {
        let defs = retry("definition", Duration::from_secs(30), || {
            let mgr = mgr.clone();
            async move { mgr.goto(doc, pos, GotoKind::Definition).await.ok().filter(|d| !d.is_empty()) }
        })
        .await;
        assert_eq!((defs[0].path.to_path_buf(), defs[0].range.start.line), (theme.clone(), line), "{pos:?}");
    }
    // The `@use` path is a document link, which Go to Declaration follows.
    let links = mgr.document_links(doc).await.unwrap();
    assert!(
        links
            .iter()
            .any(|l| l.range.start.line == 0 && l.path.as_ref().map(|p| p.to_path_buf()) == Some(theme.clone())),
        "{links:?}"
    );
    let hover = mgr.hover(doc, Pos::new(3, 17), Default::default()).await.unwrap().unwrap();
    assert!(hover.contents.value.contains("#336699") && hover.contents.value.contains("Brand colour"));
    let hover = mgr.hover(doc, Pos::new(4, 10), Default::default()).await.unwrap().unwrap();
    assert!(hover.contents.value.contains("Rounded corners"), "{}", hover.contents.value);

    // `$` lists the module's variables, `+` its mixins.
    let edited = format!("{source}  margin: theme.$\n  +theme.\n");
    mgr.did_change(
        doc,
        2,
        &[AppliedChange { range: Range::point(Pos::new(5, 0)), text: edited[source.len()..].into() }],
        &|| unreachable!(),
    );
    let labels = |list: ide_lsp::types::CompletionList| list.items.into_iter().map(|i| i.label).collect::<Vec<_>>();
    let vars = labels(mgr.completion(doc, Pos::new(5, 16), Some("$".into()), Default::default()).await.unwrap());
    assert!(vars.iter().any(|l| l.contains("$brand")), "{vars:?}");
    let mixins = labels(mgr.completion(doc, Pos::new(6, 9), Some(".".into()), Default::default()).await.unwrap());
    assert!(mixins.iter().any(|l| l.contains("rounded")), "{mixins:?}");

    let errors = retry("diagnostics", Duration::from_secs(30), || {
        let found = events.lock().iter().rev().find_map(|event| match event {
            IdeEvent::Diagnostics { source, items, .. } if source == name && !items.is_empty() => Some(items.clone()),
            _ => None,
        });
        async move { found }
    })
    .await;
    assert!(errors.iter().any(|d| d.range.start.line >= 5), "{errors:?}");
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// #7733: opening a reactor and its child in independent windows must not
/// run a second automatic compiler over the existing Maven output directories.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires jdtls on PATH (or OPENIDEA_TEST_JDTLS), a compatible JDK and Maven"]
async fn jdtls_overlapping_windows_do_not_rebuild_the_same_maven_outputs() {
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap().join("reactor");
    let child = root.join("core");
    let source = child.join("src/main/java/demo/Greeter.java");
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(root.join("pom.xml"), r#"<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>reactor</artifactId><version>1</version><packaging>pom</packaging><modules><module>core</module></modules><properties><maven.compiler.release>21</maven.compiler.release></properties></project>"#).unwrap();
    std::fs::write(child.join("pom.xml"), r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>reactor</artifactId><version>1</version></parent><artifactId>core</artifactId></project>"#).unwrap();
    let text = "package demo;\npublic class Greeter { public int value() { return 1; } }\n";
    std::fs::write(&source, text).unwrap();
    let coordinator = Arc::new(ide_lsp::JavaBuildCoordinator::default());
    let create = |root: &Path, workspace: &str| {
        let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
        java.language_servers.retain(|s| s.name == "jdtls");
        let server = &mut java.language_servers[0];
        if let Ok(bin) = std::env::var("OPENIDEA_TEST_JDTLS") {
            server.command = bin;
        }
        server.args.extend(["-data".into(), dir.path().join(workspace).to_string_lossy().into_owned()]);
        let (mgr, events) = manager(root, LanguageRegistry::from_configs(vec![java]));
        mgr.set_java_build_coordinator(coordinator.clone());
        (mgr, events)
    };
    let (parent, _) = create(&root, "parent-data");
    let (secondary, _) = create(&child, "child-data");
    let parent_doc = DocId::next();
    parent.did_open(parent_doc, &source, &LanguageId::new("java"), 1, text);
    assert_eq!(
        parent.java_build(&child, false, &Default::default()).await.unwrap(),
        ide_lsp::jdtls::JavaBuildStatus::Succeeded
    );
    let output = child.join("target/classes/demo/Greeter.class");
    let before = std::fs::metadata(&output).unwrap().modified().unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;

    let child_doc = DocId::next();
    secondary.did_open(child_doc, &source, &LanguageId::new("java"), 1, text);
    secondary
        .wait_jdtls_imported(&source, tokio::time::Instant::now() + Duration::from_secs(120), &Default::default())
        .await
        .unwrap();
    let cp = secondary.java_classpath(&child, false, &Default::default()).await.unwrap();
    assert!(cp.class_paths.iter().any(|p| p.ends_with("target/classes") || p.ends_with("target\\classes")));
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        std::fs::metadata(&output).unwrap().modified().unwrap(),
        before,
        "the secondary workspace automatically rebuilt the shared class"
    );
    eprintln!("secondary imported the Maven project without rewriting Greeter.class");

    assert_eq!(
        secondary.java_build(&child, false, &Default::default()).await.unwrap(),
        ide_lsp::jdtls::JavaBuildStatus::Succeeded
    );
    parent.shutdown_all().await;
    let changed = text.replace("return 1;", "return 2;");
    let line = text.lines().nth(1).unwrap();
    secondary.did_change(
        child_doc,
        2,
        &[AppliedChange {
            range: Range::new(Pos::new(1, 0), Pos::new(1, line.len() as u32)),
            text: changed.lines().nth(1).unwrap().to_owned(),
        }],
        &|| changed.clone(),
    );
    std::fs::write(&source, &changed).unwrap();
    secondary.did_save(child_doc, &changed);
    let previous = std::fs::read(&output).unwrap();
    retry("promoted secondary automatically compiles the saved change", Duration::from_secs(60), || async {
        std::fs::read(&output).ok().filter(|bytes| bytes != &previous).map(|_| ())
    })
    .await;
    secondary.shutdown_all().await;
}

/// Project and Libraries with java-analyzer: a library class used by other classes of its
/// jar (a Minecraft screen registered by `MenuScreens`), by name and through a subclass.
/// Needs a java-analyzer that announces `java-analyzer/findUsagesInLibraries`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires OPENIDEA_TEST_JAVA_ANALYZER (with findUsagesInLibraries), javac and jar on PATH"]
async fn java_analyzer_finds_usages_in_libraries() {
    let analyzer = std::env::var("OPENIDEA_TEST_JAVA_ANALYZER").expect("set OPENIDEA_TEST_JAVA_ANALYZER");
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let write = |rel: &str, text: &str| {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    };
    write("lib-src/demo/Screen.java", "package demo;\npublic class Screen {\n  public void draw() {}\n}\n");
    write("lib-src/demo/Furnace.java", "package demo;\npublic class Furnace extends Screen {}\n");
    write(
        "lib-src/demo/Menus.java",
        "package demo;\npublic class Menus {\n  static final Object FURNACE = (Runnable) Screen::new;\n}\n",
    );
    write(
        "lib-src/demo/Kitchen.java",
        "package demo;\npublic class Kitchen {\n  void cook(Furnace f) { f.draw(); }\n}\n",
    );
    let source = "package app;\nimport demo.Screen;\nclass App {\n  void run(Screen s) { s.draw(); }\n}\n";
    let app = write("src/app/App.java", source);
    write("java-analyzer.toml", "[[module]]\nname = \"app\"\nsources = [\"src\"]\nclasspath = [\"lib/*.jar\"]\n");
    std::fs::create_dir(root.join("lib")).unwrap();
    let run = |command: &mut std::process::Command| assert!(command.current_dir(&root).status().unwrap().success());
    run(std::process::Command::new("javac")
        .args(["-d", "classes"])
        .args(["Screen", "Furnace", "Menus", "Kitchen"].map(|name| format!("lib-src/demo/{name}.java"))));
    run(std::process::Command::new("jar").args(["--create", "--file", "lib/demo.jar", "-C", "classes", "."]));

    let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
    java.language_servers.retain(|s| s.name == "java-analyzer");
    java.language_servers[0].command = analyzer;
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![java]));
    let doc = DocId::next();
    mgr.did_open(doc, &app, &LanguageId::new("java"), 1, source);
    retry("java-analyzer ready", Duration::from_secs(60), || {
        let status = last_status(&events, "java-analyzer");
        async move { matches!(status, Some((ServerStatus::Ready, _))).then_some(()) }
    })
    .await;
    let usages = |doc, pos, libraries| {
        let mgr = &mgr;
        async move {
            let found =
                mgr.references_streaming(doc, pos, false, true, libraries, Default::default(), None).await.unwrap();
            let mut files: Vec<String> =
                found.locations.iter().map(|l| l.path.file_name().unwrap().to_string_lossy().into_owned()).collect();
            files.sort();
            files.dedup();
            (files, found.libraries_skipped)
        }
    };
    let class = Pos::new(3, source.lines().nth(3).unwrap().find("Screen").unwrap() as u32);
    let method = Pos::new(3, source.lines().nth(3).unwrap().find("draw").unwrap() as u32);
    let project = retry("project usages", Duration::from_secs(60), || async {
        let found = usages(doc, class, false).await;
        (!found.0.is_empty()).then_some(found)
    })
    .await;
    assert_eq!(project, (vec!["App.java".to_owned()], true));
    let (files, skipped) = usages(doc, class, true).await;
    assert!(!skipped);
    assert!(["App.java", "Furnace.java", "Menus.java"].iter().all(|f| files.iter().any(|x| x == f)), "{files:?}");
    let (files, _) = usages(doc, method, true).await;
    assert!(["App.java", "Kitchen.java"].iter().all(|f| files.iter().any(|x| x == f)), "{files:?}");
    // The classes opened for a search are closed again.
    assert_eq!(usages(doc, class, false).await.0, ["App.java"]);

    // Asked from the library class itself, which belongs to no module.
    let found = mgr.goto(doc, class, GotoKind::Definition).await.unwrap();
    let screen = found[0].path.to_path_buf();
    let text = std::fs::read_to_string(&screen).unwrap();
    let in_library = DocId::next();
    mgr.did_open(in_library, &screen, &LanguageId::new("java"), 1, &text);
    let (line, column) = text.lines().enumerate().find_map(|(i, l)| Some((i, l.find("class Screen")? + 6))).unwrap();
    let (files, _) = usages(in_library, Pos::new(line as u32, column as u32), true).await;
    assert!(files.iter().any(|f| f == "Menus.java"), "{files:?}");
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// A jar a Project Structure library adds resolves with java-analyzer, and stops resolving
/// once the library is removed.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires OPENIDEA_TEST_JAVA_ANALYZER (0.3.26 or later), javac and jar on PATH"]
async fn java_analyzer_resolves_project_structure_libraries() {
    use ide_core::settings::ProjectLibrary;
    let analyzer = std::env::var("OPENIDEA_TEST_JAVA_ANALYZER").expect("set OPENIDEA_TEST_JAVA_ANALYZER");
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    let write = |rel: &str, text: &str| {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        path
    };
    write("lib-src/demo/Vendor.java", "package demo;\npublic class Vendor {}\n");
    let source = "import demo.Vendor;\nclass App {\n  Vendor v;\n}\n";
    // A submodule of a Maven parent: the library has to reach it, not only the parent.
    let pom = "<project><modelVersion>4.0.0</modelVersion>";
    write(
        "pom.xml",
        &format!(
            "{pom}<groupId>g</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>app</module></modules></project>"
        ),
    );
    write(
        "app/pom.xml",
        &format!(
            "{pom}<parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>app</artifactId></project>"
        ),
    );
    let app = write("app/src/main/java/App.java", source);
    std::fs::create_dir(root.join("vendor")).unwrap();
    let run = |command: &mut std::process::Command| assert!(command.current_dir(&root).status().unwrap().success());
    run(std::process::Command::new("javac").args(["-d", "classes", "lib-src/demo/Vendor.java"]));
    run(std::process::Command::new("jar").args(["--create", "--file", "vendor/vendor.jar", "-C", "classes", "."]));

    let mut java = LanguageRegistry::load(None).unwrap().get(&LanguageId::new("java")).unwrap();
    java.language_servers.retain(|s| s.name == "java-analyzer");
    java.language_servers[0].command = analyzer;
    let (mgr, _events) = manager(&root, LanguageRegistry::from_configs(vec![java]));
    let libraries = Arc::new(std::sync::Mutex::new(Vec::<ProjectLibrary>::new()));
    let (configured, project) = (libraries.clone(), root.clone());
    mgr.set_config_hook(Box::new(move |cfg, _| {
        ide_sdk::apply::configure_java_analyzer_libraries(cfg, &project, &configured.lock().unwrap());
    }));
    let doc = DocId::next();
    mgr.did_open(doc, &app, &LanguageId::new("java"), 1, source);
    // Only references are captured, so the closure can be called for every retry.
    let (server, own) = (&mgr, &app);
    let definition = move |found: bool| async move {
        let targets = server.goto(doc, Pos::new(2, 3), GotoKind::Definition).await.unwrap_or_default();
        // The import is a fallback target while the class itself is unknown.
        (targets.iter().any(|t| t.path.to_path_buf() != *own) == found).then_some(())
    };
    retry("no library yet", Duration::from_secs(60), || definition(false)).await;
    libraries.lock().unwrap().push(ProjectLibrary {
        name: "vendor".into(),
        classes: vec!["vendor".into()],
        // Like servlet-api: main code compiles against it though no run has it.
        scope: ide_core::settings::DependencyScope::Provided,
        ..Default::default()
    });
    mgr.reconfigure().await;
    retry("library added", Duration::from_secs(60), || definition(true)).await;
    libraries.lock().unwrap().clear();
    mgr.reconfigure().await;
    retry("library removed", Duration::from_secs(60), || definition(false)).await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// A Svelte component's usages from svelte-language-server's `$/getComponentReferences`: the
/// imports binding it, its opening tags and its script references, in Svelte and TypeScript files.
/// Set `OPENIDEA_TEST_NPM_TOOLS` to a dir with `npm i svelte-language-server`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires svelte-language-server (OPENIDEA_TEST_NPM_TOOLS)"]
async fn svelte_component_references_list_tags_and_imports() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    std::fs::write(root.join("package.json"), "{\"name\":\"app\",\"private\":true,\"type\":\"module\"}").unwrap();
    std::fs::write(root.join("tsconfig.json"), "{\"compilerOptions\":{\"strict\":true},\"include\":[\"src/**/*\"]}")
        .unwrap();
    std::fs::create_dir_all(root.join("src/lib")).unwrap();
    let button = root.join("src/lib/Button.svelte");
    let button_text =
        "<script lang=\"ts\">\n  let { label }: { label: string } = $props();\n</script>\n\n<button>{label}</button>\n";
    std::fs::write(&button, button_text).unwrap();
    let app = root.join("src/App.svelte");
    std::fs::write(
        &app,
        "<script lang=\"ts\">\n  import Button from './lib/Button.svelte';\n</script>\n\n<Button label=\"a\" />\n<div>\n  <Button label=\"b\"></Button>\n</div>\n",
    )
    .unwrap();
    let main = root.join("src/main.ts");
    std::fs::write(&main, "import Button from './lib/Button.svelte';\nexport const B = Button;\n").unwrap();

    let svelte = lang("svelte", "svelte", svelte_server(&tools));
    let (mgr, _events) = manager(&root, LanguageRegistry::from_configs(vec![svelte]));
    let doc = DocId::next();
    mgr.did_open(doc, &button, &LanguageId::new("svelte"), 1, button_text);
    let found = retry("component references", Duration::from_secs(90), || {
        let mgr = mgr.clone();
        async move {
            let found = mgr.file_references(doc, ide_core::CancellationToken::new()).await.ok()?;
            (!found.is_empty()).then_some(found)
        }
    })
    .await;
    let mut at: Vec<_> = found.iter().map(|l| (l.path.to_path_buf(), l.range.start.line, l.range.start.col)).collect();
    at.sort();
    assert_eq!(at, [(app.clone(), 1, 9), (app.clone(), 4, 1), (app, 6, 3), (main.clone(), 0, 7), (main, 1, 17)]);
    mgr.shutdown_all().await;
}

/// svelte-language-server reads the project's TS/JS files itself; an unsaved edit to one
/// reaches it only through `$/onDidChangeTsOrJsFile`, so a component's types follow the
/// editor. Set `OPENIDEA_TEST_NPM_TOOLS` to a dir with `npm i svelte-language-server`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires svelte-language-server (OPENIDEA_TEST_NPM_TOOLS)"]
async fn svelte_component_follows_unsaved_typescript_edits() {
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    std::fs::write(root.join("package.json"), "{\"name\":\"app\",\"private\":true,\"type\":\"module\"}").unwrap();
    std::fs::write(root.join("tsconfig.json"), "{\"compilerOptions\":{\"strict\":true},\"include\":[\"src/**/*\"]}")
        .unwrap();
    std::fs::create_dir_all(root.join("src")).unwrap();
    let util = root.join("src/util.ts");
    let util_text = "export const value: number = 1;\n";
    std::fs::write(&util, util_text).unwrap();
    let app = root.join("src/App.svelte");
    let app_text = "<script lang=\"ts\">\n  import { value } from './util';\n  const shown = value;\n  const total: number = value;\n</script>\n\n<p>{shown}{total}</p>\n";
    std::fs::write(&app, app_text).unwrap();

    let svelte = lang("svelte", "svelte", svelte_server(&tools));
    let mut typescript = lang("typescript", "ts", npm_server(&tools, "unused", "unused", None));
    typescript.language_servers.clear();
    let (mgr, events) = manager(&root, LanguageRegistry::from_configs(vec![svelte, typescript]));
    let app_doc = DocId::next();
    mgr.did_open(app_doc, &app, &LanguageId::new("svelte"), 1, app_text);
    let util_doc = DocId::next();
    mgr.did_open(util_doc, &util, &LanguageId::new("typescript"), 1, util_text);
    // `shown` in `const shown = value;`.
    let pos = Pos::new(2, 9);
    let hover = |ty: &'static str| {
        let mgr = mgr.clone();
        async move {
            let hover = mgr.hover(app_doc, pos, Default::default()).await.ok().flatten()?;
            hover.contents.value.contains(&format!("const shown: {ty}")).then_some(())
        }
    };
    retry("hover before the edit", Duration::from_secs(90), || hover("number")).await;

    // `number = 1` → `string = "a"`, not saved.
    mgr.did_change(
        util_doc,
        2,
        &[AppliedChange { range: Range::new(Pos::new(0, 20), Pos::new(0, 30)), text: "string = \"a\"".into() }],
        &|| unreachable!(),
    );
    retry("hover after the edit", Duration::from_secs(20), || hover("string")).await;
    // The server asks for its diagnostics again: `total` no longer type-checks.
    retry("diagnostics after the edit", Duration::from_secs(20), || {
        let found = events.lock().iter().any(|e| {
            matches!(e, IdeEvent::Diagnostics { path, items, .. }
                if path == &app && items.iter().any(|d| d.message.contains("not assignable to type 'number'")))
        });
        async move { found.then_some(()) }
    })
    .await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// Applies `edits` (ASCII text, so UTF-16 columns are bytes) to `text`.
fn apply_ascii_edits(text: &str, edits: &[ide_core::TextEdit]) -> String {
    let offset =
        |p: Pos| text.split_inclusive('\n').take(p.line as usize).map(str::len).sum::<usize>() + p.col as usize;
    let mut edits = edits.to_vec();
    edits.sort_by_key(|e| std::cmp::Reverse(e.range.start));
    let mut out = text.to_owned();
    for e in edits {
        out.replace_range(offset(e.range.start)..offset(e.range.end), &e.new_text);
    }
    out
}

/// Moving files in a Svelte project: svelte-language-server updates the imports in Svelte files
/// and of Svelte files, vtsls those in TypeScript files, each once. Set `OPENIDEA_TEST_NPM_TOOLS`
/// to a dir with `npm i svelte-language-server @vtsls/language-server`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires svelte-language-server and @vtsls/language-server (OPENIDEA_TEST_NPM_TOOLS)"]
async fn svelte_file_moves_update_imports_in_svelte_files() {
    use ide_core::{CancellationToken, FileEdit, TextEdit};
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let node = std::env::var("OPENIDEA_TEST_NODE").unwrap_or_else(|_| "node".into());
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    std::fs::write(root.join("package.json"), "{\"name\":\"app\",\"private\":true,\"type\":\"module\"}").unwrap();
    std::fs::write(root.join("tsconfig.json"), "{\"compilerOptions\":{\"strict\":true},\"include\":[\"src/**/*\"]}")
        .unwrap();
    let src = root.join("src");
    std::fs::create_dir_all(&src).unwrap();
    std::fs::write(src.join("util.ts"), "export const value: number = 1;\n").unwrap();
    std::fs::write(src.join("Button.svelte"), "<button>ok</button>\n").unwrap();
    let app = src.join("App.svelte");
    let app_text = "<script lang=\"ts\">\n  import Button from './Button.svelte';\n  import { value } from './util';\n</script>\n\n<Button />\n<p>{value}</p>\n";
    std::fs::write(&app, app_text).unwrap();
    let main = src.join("main.ts");
    let main_text =
        "import { value } from './util';\nimport App from './App.svelte';\nexport const all = [value, App];\n";
    std::fs::write(&main, main_text).unwrap();

    // Started with node: the npm shims need `node` on the launcher's `PATH`.
    let registry = LanguageRegistry::load(None).unwrap();
    let mut svelte = registry.get(&LanguageId::new("svelte")).unwrap();
    svelte.language_servers.retain(|s| s.name == "svelte-language-server");
    svelte.language_servers[0].command = node.clone();
    svelte.language_servers[0]
        .args
        .insert(0, tools.join("node_modules/svelte-language-server/bin/server.js").to_string_lossy().into_owned());
    let mut typescript = registry.get(&LanguageId::new("typescript")).unwrap();
    typescript.language_servers.retain(|s| s.name == "vtsls");
    typescript.language_servers[0].command = node;
    typescript.language_servers[0]
        .args
        .insert(0, tools.join("node_modules/@vtsls/language-server/bin/vtsls.js").to_string_lossy().into_owned());
    let (mgr, _events) = manager(&root, LanguageRegistry::from_configs(vec![svelte, typescript]));
    let app_doc = DocId::next();
    mgr.did_open(app_doc, &app, &LanguageId::new("svelte"), 1, app_text);
    let main_doc = DocId::next();
    mgr.did_open(main_doc, &main, &LanguageId::new("typescript"), 1, main_text);
    // Both servers have loaded the project: `value` resolves in each file.
    for (doc, pos) in [(app_doc, Pos::new(6, 5)), (main_doc, Pos::new(2, 21))] {
        retry("hover on value", Duration::from_secs(90), || {
            let mgr = mgr.clone();
            async move {
                let hover = mgr.hover(doc, pos, Default::default()).await.ok().flatten()?;
                hover.contents.value.contains("value: number").then_some(())
            }
        })
        .await;
    }
    let edits_of = |edit: &ide_core::WorkspaceEdit, path: &Path| -> Vec<TextEdit> {
        edit.files
            .iter()
            .filter_map(|f| match f {
                FileEdit::Edit { path: p, edits, .. } if p.to_path_buf() == path => Some(edits.clone()),
                _ => None,
            })
            .flatten()
            .collect()
    };

    // Makes a move as the IDE does: the edits at the old paths, then the move, then the news.
    let mut version = 1;
    let mut texts =
        std::collections::HashMap::from([(app.clone(), app_text.to_owned()), (main.clone(), main_text.to_owned())]);
    let mut docs = std::collections::HashMap::from([(app.clone(), app_doc), (main.clone(), main_doc)]);
    let mut perform = |edit: &ide_core::WorkspaceEdit, from: &Path, to: &Path| {
        version += 1;
        for (path, text) in texts.iter_mut() {
            let edits = edits_of(edit, path);
            if edits.is_empty() {
                continue;
            }
            let new = apply_ascii_edits(text, &edits);
            let end = Pos::new(text.matches('\n').count() as u32, text.rsplit('\n').next().unwrap().len() as u32);
            let whole = AppliedChange { range: Range::new(Pos::new(0, 0), end), text: new.clone() };
            mgr.did_change(docs[path], version, &[whole], &|| new.clone());
            std::fs::write(path, &new).unwrap();
            *text = new;
        }
        std::fs::rename(from, to).unwrap();
        if let Some(doc) = docs.remove(from) {
            let text = texts.remove(from).unwrap();
            mgr.did_close(doc);
            let moved = DocId::next();
            mgr.did_open(moved, to, &LanguageId::new("svelte"), 1, &text);
            docs.insert(to.to_path_buf(), moved);
            texts.insert(to.to_path_buf(), text);
        }
        mgr.did_rename_files(&[(from.to_path_buf(), to.to_path_buf())]);
        mgr.watched_files_changed(&[to.to_path_buf()], &[], &[from.to_path_buf()], &[]);
        texts.clone()
    };

    // A TypeScript file: vtsls updates main.ts, the Svelte server App.svelte, each once.
    let lib = src.join("lib");
    std::fs::create_dir_all(&lib).unwrap();
    let (from, to) = (src.join("util.ts"), lib.join("util.ts"));
    let moved = mgr.will_rename_files(&[(from.clone(), to.clone())], CancellationToken::new()).await.unwrap();
    assert_eq!(edits_of(&moved.edit, &main).len(), 1, "{moved:?}");
    let texts = perform(&moved.edit, &from, &to);
    assert!(texts[&app].contains("import { value } from './lib/util';"), "{}", texts[&app]);
    assert!(texts[&main].starts_with("import { value } from './lib/util';\n"), "{}", texts[&main]);
    retry("hover on value after moving util.ts", Duration::from_secs(30), || {
        let mgr = mgr.clone();
        async move {
            let hover = mgr.hover(app_doc, Pos::new(6, 5), Default::default()).await.ok().flatten()?;
            hover.contents.value.contains("value: number").then_some(())
        }
    })
    .await;

    // A Svelte file: the Svelte server updates its importers, Svelte or TypeScript, and its own
    // imports, at the path it has before the move.
    let (from, to) = (app.clone(), lib.join("App.svelte"));
    let moved = mgr.will_rename_files(&[(from.clone(), to.clone())], CancellationToken::new()).await.unwrap();
    assert!(edits_of(&moved.edit, &to).is_empty(), "{moved:?}");
    let texts = perform(&moved.edit, &from, &to);
    assert!(texts[&main].contains("import App from './lib/App.svelte';"), "{}", texts[&main]);
    let app_text = &texts[&to];
    assert!(app_text.contains("import Button from '../Button.svelte';"), "{app_text}");
    assert!(app_text.contains("import { value } from './util';"), "{app_text}");

    // Its project follows the moves (the requests left it as it was): the imports resolve.
    let app_doc = docs[&to];
    let button = src.join("Button.svelte");
    retry("definition of the Button import after the moves", Duration::from_secs(30), || {
        let mgr = mgr.clone();
        let button = button.clone();
        async move {
            let found = mgr.goto(app_doc, Pos::new(1, 26), GotoKind::Definition).await.ok()?;
            found.iter().any(|l| l.path.to_path_buf() == button).then_some(())
        }
    })
    .await;
    retry("hover on value after the moves", Duration::from_secs(30), || {
        let mgr = mgr.clone();
        async move {
            let hover = mgr.hover(app_doc, Pos::new(6, 5), Default::default()).await.ok().flatten()?;
            hover.contents.value.contains("value: number").then_some(())
        }
    })
    .await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}

/// A folder move that is not made (its preview cancelled): the Svelte server's requests drop the
/// components open in the folder from its documents; they are sent again, with their unsaved
/// text. Set `OPENIDEA_TEST_NPM_TOOLS` to a dir with `npm i svelte-language-server`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires svelte-language-server (OPENIDEA_TEST_NPM_TOOLS)"]
async fn svelte_folder_move_edits_keep_open_components_served() {
    use ide_core::{CancellationToken, FileEdit};
    let tools = std::path::PathBuf::from(std::env::var("OPENIDEA_TEST_NPM_TOOLS").expect("OPENIDEA_TEST_NPM_TOOLS"));
    let node = std::env::var("OPENIDEA_TEST_NODE").unwrap_or_else(|_| "node".into());
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    std::fs::write(root.join("package.json"), "{\"name\":\"app\",\"private\":true,\"type\":\"module\"}").unwrap();
    std::fs::write(root.join("tsconfig.json"), "{\"compilerOptions\":{\"strict\":true},\"include\":[\"src/**/*\"]}")
        .unwrap();
    let src = root.join("src");
    let widgets = src.join("widgets");
    std::fs::create_dir_all(&widgets).unwrap();
    std::fs::write(src.join("util.ts"), "export const value: number = 1;\n").unwrap();
    let card = widgets.join("Card.svelte");
    let card_disk = "<script lang=\"ts\">\n  import { value } from '../util';\n</script>\n\n<p>{value}</p>\n";
    std::fs::write(&card, card_disk).unwrap();
    // Open with an unsaved line.
    let card_text = format!("{card_disk}<b>{{value}}</b>\n");
    let app = src.join("App.svelte");
    let app_text = "<script lang=\"ts\">\n  import Card from './widgets/Card.svelte';\n</script>\n\n<Card />\n";
    std::fs::write(&app, app_text).unwrap();

    let registry = LanguageRegistry::load(None).unwrap();
    let mut svelte = registry.get(&LanguageId::new("svelte")).unwrap();
    svelte.language_servers.retain(|s| s.name == "svelte-language-server");
    svelte.language_servers[0].command = node;
    svelte.language_servers[0]
        .args
        .insert(0, tools.join("node_modules/svelte-language-server/bin/server.js").to_string_lossy().into_owned());
    let (mgr, _events) = manager(&root, LanguageRegistry::from_configs(vec![svelte]));
    let card_doc = DocId::next();
    mgr.did_open(card_doc, &card, &LanguageId::new("svelte"), 1, &card_text);
    let app_doc = DocId::next();
    mgr.did_open(app_doc, &app, &LanguageId::new("svelte"), 1, app_text);
    let hover_value = |what: &'static str, pos: Pos, timeout: u64| {
        let mgr = mgr.clone();
        retry(what, Duration::from_secs(timeout), move || {
            let mgr = mgr.clone();
            async move {
                let hover = mgr.hover(card_doc, pos, Default::default()).await.ok().flatten()?;
                hover.contents.value.contains("value: number").then_some(())
            }
        })
    };
    hover_value("hover on value", Pos::new(5, 4), 90).await;

    let moved = mgr.will_rename_files(&[(widgets.clone(), src.join("ui"))], CancellationToken::new()).await.unwrap();
    let app_edits: Vec<String> = moved
        .edit
        .files
        .iter()
        .filter_map(|f| match f {
            FileEdit::Edit { path, edits, .. } if path.to_path_buf() == app => Some(edits.clone()),
            _ => None,
        })
        .flatten()
        .map(|e| e.new_text)
        .collect();
    assert_eq!(app_edits, ["./ui/Card.svelte"], "{moved:?}");

    // Not moved: the server has the component's unsaved text, and follows its edits.
    hover_value("hover on the unsaved line after the move was not made", Pos::new(5, 4), 20).await;
    let end = Pos::new(card_text.matches('\n').count() as u32, 0);
    let text = format!("{card_text}<i>{{value}}</i>\n");
    let change = AppliedChange { range: Range::new(end, end), text: "<i>{value}</i>\n".into() };
    mgr.did_change(card_doc, 2, &[change], &|| text.clone());
    hover_value("hover on an edit after the move was not made", Pos::new(6, 4), 20).await;
    tokio::time::timeout(Duration::from_secs(10), mgr.shutdown_all()).await.unwrap();
}
