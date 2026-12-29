use ide_run::{RunConfig, detect};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn project(files: &[(&str, &str)]) -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    for (path, content) in files {
        let p = dir.path().join(path);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, content).unwrap();
    }
    dir
}

fn find<'a>(configs: &'a [RunConfig], id: &str) -> &'a RunConfig {
    configs
        .iter()
        .find(|c| c.id == id)
        .unwrap_or_else(|| panic!("missing {id}; have {:?}", configs.iter().map(|c| &c.id).collect::<Vec<_>>()))
}

fn ids(configs: &[RunConfig]) -> Vec<&str> {
    configs.iter().map(|c| c.id.as_str()).collect()
}

fn cmdline(c: &RunConfig) -> String {
    std::iter::once(c.command.as_str()).chain(c.args.iter().map(String::as_str)).collect::<Vec<_>>().join(" ")
}

#[test]
fn empty_project_detects_nothing() {
    let dir = tempfile::tempdir().unwrap();
    assert!(detect(dir.path()).is_empty());
    assert!(detect(Path::new("/definitely/not/here")).is_empty());
}

#[test]
fn npm_scripts_with_lockfile_package_manager() {
    let dir = project(&[
        ("package.json", r#"{"scripts":{"dev":"vite","test":"vitest","build":"vite build","test:e2e":"playwright"}}"#),
        ("pnpm-lock.yaml", ""),
    ]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["npm:build", "npm:dev", "npm:test", "npm:test:e2e"]);
    let dev = find(&c, "npm:dev");
    assert_eq!(cmdline(dev), "pnpm run dev");
    assert!(dev.detected && !dev.is_test);
    assert!(dev.extras.emulate_terminal);
    assert!(find(&c, "npm:build").extras.emulate_terminal);
    assert_eq!(dev.kind, "npm");
    assert!(find(&c, "npm:test").is_test);
    assert!(!find(&c, "npm:test").extras.emulate_terminal);
    assert!(find(&c, "npm:test:e2e").is_test);
    assert!(!find(&c, "npm:test:e2e").extras.emulate_terminal);
}

#[test]
fn playwright_scripts_and_configs() {
    let dir = project(&[
        ("package.json", r#"{"scripts":{"e2e":"cross-env CI=1 playwright test --project=chromium","test":"vitest"}}"#),
        ("playwright.config.ts", ""),
        ("site/package.json", r#"{"devDependencies":{"@playwright/test":"^1.56.0"}}"#),
        ("site/playwright.config.ts", ""),
    ]);
    let c = detect(dir.path());
    let e2e = find(&c, "npm:e2e");
    assert!(e2e.is_test);
    assert_eq!(e2e.extras.test_runner.as_deref(), Some("playwright"));
    assert_eq!(find(&c, "npm:test").extras.test_runner, None);
    // The root's script runs Playwright already; the nested package has none.
    assert!(!ids(&c).contains(&"playwright"));
    let site = find(&c, "playwright:site");
    assert_eq!(cmdline(site), "npx playwright test");
    assert_eq!(site.name, "site: playwright test");
    assert!(site.is_test && site.detected);
    assert_eq!(site.kind, "node");
    assert_eq!(site.cwd.as_deref(), Some(Path::new("site")));
    assert_eq!(site.extras.test_runner.as_deref(), Some("playwright"));
    assert_eq!(site.debug_adapter.as_deref(), Some("js-debug"));
}

#[test]
fn cypress_scripts_dependencies_and_configs() {
    let dir = project(&[
        ("package.json", r#"{"scripts":{"cy:run":"cypress run --browser chrome","cy:open":"cypress open"}}"#),
        ("cypress.config.ts", ""),
        ("web/package.json", r#"{"devDependencies":{"cypress":"^15.0.0"}}"#),
        ("docs/package.json", r#"{"scripts":{"build":"vite build"}}"#),
        ("docs/cypress.config.js", ""),
    ]);
    let c = detect(dir.path());
    let run = find(&c, "npm:cy:run");
    assert!(run.is_test);
    assert_eq!(run.extras.test_runner.as_deref(), Some("cypress"));
    assert!(!find(&c, "npm:cy:open").is_test);
    // The root's script runs Cypress already.
    assert!(!ids(&c).contains(&"cypress"));
    let web = find(&c, "cypress:web");
    assert_eq!(cmdline(web), "npx cypress run");
    assert_eq!(web.name, "web: cypress run");
    assert!(web.is_test && web.detected);
    assert_eq!(web.kind, "cypress");
    assert_eq!(web.cwd.as_deref(), Some(Path::new("web")));
    assert_eq!(find(&c, "cypress:docs").kind, "cypress");
}

#[test]
fn node_test_scripts() {
    let dir = project(&[(
        "package.json",
        r#"{"scripts":{"test":"node --import tsx --test","check":"tsx --test src/","tap":"node --test --test-reporter=tap","start":"node server.js --test"}}"#,
    )]);
    let c = detect(dir.path());
    assert_eq!(find(&c, "npm:test").extras.test_runner.as_deref(), Some("node-test"));
    let check = find(&c, "npm:check");
    assert!(check.is_test);
    assert_eq!(check.extras.test_runner.as_deref(), Some("node-test"));
    // A reporter of its own: run as written, without the IDE's.
    assert_eq!(find(&c, "npm:tap").extras.test_runner, None);
    assert_eq!(find(&c, "npm:start").extras.test_runner, None);
}

#[test]
fn mocha_scripts() {
    let dir = project(&[(
        "package.json",
        r#"{"scripts":{"spec":"mocha --recursive","test":"nyc ./node_modules/.bin/mocha","lint":"eslint mocha.config.js"}}"#,
    )]);
    let c = detect(dir.path());
    let spec = find(&c, "npm:spec");
    assert!(spec.is_test);
    assert_eq!(spec.extras.test_runner.as_deref(), Some("mocha"));
    assert_eq!(find(&c, "npm:test").extras.test_runner.as_deref(), Some("mocha"));
    assert!(!find(&c, "npm:lint").is_test);
}

#[test]
fn jasmine_scripts() {
    let dir = project(&[(
        "package.json",
        r#"{"scripts":{"spec":"jasmine --config=spec/support/jasmine.json","test":"tsc && node node_modules/jasmine/bin/jasmine.js","browser":"jasmine-browser-runner runSpecs"}}"#,
    )]);
    let c = detect(dir.path());
    let spec = find(&c, "npm:spec");
    assert!(spec.is_test);
    assert_eq!(spec.extras.test_runner.as_deref(), Some("jasmine"));
    assert_eq!(find(&c, "npm:test").extras.test_runner.as_deref(), Some("jasmine"));
    assert!(!find(&c, "npm:browser").is_test);
}

#[test]
fn package_manager_selection() {
    for (lock, pm) in [("yarn.lock", "yarn"), ("bun.lockb", "bun"), ("bun.lock", "bun"), ("package-lock.json", "npm")] {
        let dir = project(&[("package.json", r#"{"scripts":{"start":"node ."}}"#), (lock, "")]);
        assert_eq!(find(&detect(dir.path()), "npm:start").command, pm, "{lock}");
    }
    let dir = project(&[("package.json", r#"{"packageManager":"yarn@4.1.0","scripts":{"start":"x"}}"#)]);
    assert_eq!(find(&detect(dir.path()), "npm:start").command, "yarn");
}

#[test]
fn npm_workspace_packages() {
    let dir = project(&[
        ("package.json", r#"{"workspaces":["packages/*"],"scripts":{"lint":"eslint"}}"#),
        ("packages/web/package.json", r#"{"name":"@acme/web","scripts":{"dev":"vite"}}"#),
        ("packages/api/package.json", r#"{"scripts":{"test":"jest"}}"#),
        ("packages/notapkg/readme.md", ""),
    ]);
    let c = detect(dir.path());
    let web = find(&c, "npm:@acme/web:dev");
    assert_eq!(web.cwd.as_deref(), Some(Path::new("packages/web")));
    assert_eq!(cmdline(web), "npm run dev");
    let api = find(&c, "npm:packages/api:test");
    assert!(api.is_test);

    let dir = project(&[
        ("package.json", "{}"),
        ("pnpm-lock.yaml", ""),
        ("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - \"libs/core\"\n"),
        ("apps/site/package.json", r#"{"name":"site","scripts":{"build":"astro build"}}"#),
        ("libs/core/package.json", r#"{"name":"core","scripts":{"test":"vitest"}}"#),
    ]);
    let c = detect(dir.path());
    assert_eq!(cmdline(find(&c, "npm:site:build")), "pnpm run build");
    assert!(find(&c, "npm:core:test").is_test);
}

#[test]
fn cargo_single_package() {
    let dir =
        project(&[("Cargo.toml", "[package]\nname = \"app\"\nversion = \"0.1.0\"\n"), ("src/main.rs", "fn main() {}")]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["cargo:run:app", "cargo:test", "cargo:build"]);
    let run = find(&c, "cargo:run:app");
    assert_eq!(cmdline(run), "cargo run");
    assert_eq!(run.debug_adapter.as_deref(), Some("codelldb"));
    assert!(find(&c, "cargo:test").is_test);
    assert_eq!(cmdline(find(&c, "cargo:test")), "cargo test");
}

#[test]
fn cargo_multiple_bins() {
    let dir = project(&[
        (
            "Cargo.toml",
            "[package]\nname = \"tool\"\nversion = \"0.1.0\"\n\n[[bin]]\nname = \"special\"\npath = \"tools/special.rs\"\n",
        ),
        ("src/main.rs", ""),
        ("src/bin/extra.rs", ""),
        ("src/bin/multi/main.rs", ""),
    ]);
    let c = detect(dir.path());
    assert_eq!(cmdline(find(&c, "cargo:run:tool")), "cargo run --bin tool");
    assert_eq!(cmdline(find(&c, "cargo:run:special")), "cargo run --bin special");
    assert_eq!(cmdline(find(&c, "cargo:run:extra")), "cargo run --bin extra");
    assert_eq!(cmdline(find(&c, "cargo:run:multi")), "cargo run --bin multi");
}

#[test]
fn cargo_workspace() {
    let dir = project(&[
        ("Cargo.toml", "[workspace]\nmembers = [\"crates/*\", \"cli\"]\nexclude = [\"crates/skip\"]\n"),
        ("crates/core/Cargo.toml", "[package]\nname = \"core\"\n"),
        ("crates/core/src/lib.rs", ""),
        ("crates/skip/Cargo.toml", "[package]\nname = \"skip\"\n"),
        ("crates/skip/src/main.rs", ""),
        ("cli/Cargo.toml", "[package]\nname = \"openidea-cli\"\n"),
        ("cli/src/main.rs", ""),
    ]);
    let c = detect(dir.path());
    assert_eq!(
        ids(&c),
        [
            "cargo:run:openidea-cli",
            "cargo:test:core",
            "cargo:test:openidea-cli",
            "cargo:test",
            "cargo:build",
            "cargo:run:skip:crates/skip",
            "cargo:test:crates/skip",
            "cargo:build:crates/skip"
        ]
    );
    assert_eq!(cmdline(&c[0]), "cargo run -p openidea-cli --bin openidea-cli");
    assert_eq!(cmdline(find(&c, "cargo:test")), "cargo test --workspace");
    let test = find(&c, "cargo:test:core");
    assert_eq!(test.extras.module.as_deref(), Some("crates/core"));
    assert_eq!(cmdline(test), "cargo test -p core");
    assert_eq!(find(&c, "cargo:run:skip:crates/skip").cwd.as_deref(), Some(Path::new("crates/skip")));
}

#[test]
fn gradle_projects() {
    let dir = project(&[
        ("build.gradle.kts", "plugins {\n    application\n    id(\"org.springframework.boot\") version \"3.2.0\"\n}\n"),
        ("gradlew", "#!/bin/sh"),
    ]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["gradle:build", "gradle:test", "gradle:run", "gradle:bootRun"]);
    if cfg!(unix) {
        assert_eq!(cmdline(find(&c, "gradle:bootRun")), "./gradlew bootRun");
    }
    assert!(find(&c, "gradle:test").is_test);

    let dir = project(&[("build.gradle", "plugins { id 'java' }\n")]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["gradle:build", "gradle:test"]);
    assert_eq!(c[0].command, "gradle");

    let dir = project(&[("build.gradle", "apply plugin: 'application'\n")]);
    assert!(detect(dir.path()).iter().any(|c| c.id == "gradle:run"));

    // Multi-module: Spring Boot applied in a subproject.
    let dir = project(&[
        ("settings.gradle", "include 'app'"),
        ("build.gradle", ""),
        ("app/build.gradle", "plugins { id 'org.springframework.boot' version '3.2.0' }"),
    ]);
    assert!(detect(dir.path()).iter().any(|c| c.id == "gradle:bootRun"));
}

#[test]
fn maven_projects() {
    let pom = "<project><build><plugins><plugin><groupId>org.springframework.boot</groupId>\
               <artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>";
    let dir = project(&[("pom.xml", pom), ("mvnw", "#!/bin/sh")]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["maven:package", "maven:test", "maven:spring-boot:run"]);
    if cfg!(unix) {
        assert_eq!(cmdline(find(&c, "maven:test")), "./mvnw test");
    }
    assert!(find(&c, "maven:test").is_test);

    let dir = project(&[("pom.xml", "<project/>")]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["maven:package", "maven:test"]);
    assert_eq!(c[0].command, "mvn");
}

const BOOT_POM: &str = "<project><artifactId>app</artifactId><build><plugins><plugin>\
                        <artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>";
const PARENT_POM: &str = "<project><packaging>pom</packaging><modules><module>app</module></modules>\
                          <build><pluginManagement><plugins><plugin>\
                          <artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></pluginManagement>\
                          </build></project>";
const BOOT_MAIN: &str = "package org.dromara;\n\nimport org.springframework.boot.SpringApplication;\n\
                         import org.springframework.boot.autoconfigure.SpringBootApplication;\n\n\
                         /** Entry. */\n@SpringBootApplication\npublic class DromaraApplication {\n\
                         \x20   public static void main(String[] args) {\n\
                         \x20       SpringApplication.run(DromaraApplication.class, args);\n    }\n}\n";

/// A folder holding a Maven back end and an npm front end, each its own repository
/// (RuoYi-Vue-Plus + plus-ui): the Maven build is detected where it is.
#[test]
fn builds_nested_in_a_folder_of_repositories() {
    let dir = project(&[
        ("RuoYi-Vue-Plus/pom.xml", PARENT_POM),
        ("RuoYi-Vue-Plus/ruoyi-admin/pom.xml", BOOT_POM),
        ("RuoYi-Vue-Plus/ruoyi-admin/src/main/java/org/dromara/DromaraApplication.java", BOOT_MAIN),
        ("RuoYi-Vue-Plus/ruoyi-admin/src/main/java/org/dromara/web/Controller.java", "package org.dromara.web;"),
        ("RuoYi-Vue-Plus/ruoyi-common/pom.xml", "<project><packaging>pom</packaging></project>"),
        ("RuoYi-Vue-Plus/ruoyi-common/ruoyi-common-core/pom.xml", "<project/>"),
        ("RuoYi-Vue-Plus/ruoyi-common/ruoyi-common-core/src/main/java/A.java", "class A {}"),
        ("plus-ui/package.json", r#"{"scripts":{"dev":"vite"}}"#),
    ]);
    let c = detect(dir.path());
    let app = find(&c, "application:RuoYi-Vue-Plus/ruoyi-admin:org.dromara.DromaraApplication");
    assert_eq!(app.name, "DromaraApplication");
    assert_eq!(app.kind, "spring-boot");
    assert_eq!(cmdline(app), "java -cp ${classpath} org.dromara.DromaraApplication");
    assert_eq!(app.cwd, None);
    assert_eq!(app.extras.module.as_deref(), Some("RuoYi-Vue-Plus/ruoyi-admin"));
    assert_eq!(app.debug_adapter.as_deref(), Some("java-debug"));
    let package = find(&c, "maven:package:RuoYi-Vue-Plus");
    assert_eq!(package.name, "RuoYi-Vue-Plus: mvn package");
    assert_eq!(cmdline(package), "mvn package");
    assert_eq!(package.cwd.as_deref(), Some(Path::new("RuoYi-Vue-Plus")));
    assert!(find(&c, "maven:test:RuoYi-Vue-Plus").is_test);
    assert!(ids(&c).contains(&"maven:spring-boot:run:RuoYi-Vue-Plus"));
    assert!(ids(&c).contains(&"npm:plus-ui:dev"));
    // Modules of the nested build are not builds of their own; only one application.
    assert!(!ids(&c).iter().any(|id| id.contains("ruoyi-common")));
    assert_eq!(c.iter().filter(|c| c.kind == "spring-boot").count(), 1);
}

/// A root `package.json` with scripts only, and the projects in `src/api` and `src/web`.
#[test]
fn projects_grouped_in_src_below_a_root_package_json() {
    let dir = project(&[
        ("package.json", r#"{"scripts":{"dev":"node dev.mjs"}}"#),
        ("src/api/settings.gradle.kts", "rootProject.name = \"api\"\n"),
        (
            "src/api/build.gradle.kts",
            "plugins {\n    java\n    id(\"org.springframework.boot\") version \"4.0.0\"\n}\n",
        ),
        ("src/api/src/main/java/org/dromara/DromaraApplication.java", BOOT_MAIN),
        ("src/web/angular.json", "{}"),
        ("src/web/package.json", r#"{"scripts":{"start":"ng serve"}}"#),
    ]);
    let c = detect(dir.path());
    assert!(ids(&c).contains(&"npm:dev"));
    let app = find(&c, "application:src/api:org.dromara.DromaraApplication");
    assert_eq!((app.kind.as_str(), app.extras.module.as_deref()), ("spring-boot", Some("src/api")));
    assert_eq!(find(&c, "gradle:bootRun:src/api").cwd.as_deref(), Some(Path::new("src/api")));
    assert_eq!(find(&c, "npm:src/web:start").cwd.as_deref(), Some(Path::new("src/web")));
}

/// RuoYi-AI opened from the folder above it (`ites-agent/ruoyi-ai`), or two folders above:
/// its application class builds the `SpringApplication` itself.
#[test]
fn spring_boot_application_of_a_repository_nested_one_or_two_levels_down() {
    const MAIN: &str = "package org.ruoyi;\n\nimport org.springframework.boot.SpringApplication;\n\
                        import org.springframework.boot.autoconfigure.SpringBootApplication;\n\n\
                        /**\n * 启动程序\n *\n * @author Lion Li\n */\n@SpringBootApplication\n\
                        public class RuoYiAIApplication {\n\n    public static void main(String[] args) {\n\
                        \x20       SpringApplication application = new SpringApplication(RuoYiAIApplication.class);\n\
                        \x20       application.run(args);\n\
                        \x20       System.out.println(\"(♥◠‿◠)ﾉﾞ     RuoYi-AI启动成功   ლ(´ڡ`ლ)\");\n    }\n}\n";
    for prefix in ["", "ites-agent/"] {
        let file = |p: &str| format!("{prefix}ruoyi-ai/{p}");
        let files = [
            (file("pom.xml"), PARENT_POM),
            (file("ruoyi-admin/pom.xml"), BOOT_POM),
            (file("ruoyi-admin/src/main/java/org/ruoyi/RuoYiAIApplication.java"), MAIN),
            (file("ruoyi-admin/src/main/java/org/ruoyi/RuoYiAIServletInitializer.java"), "package org.ruoyi;"),
            (file("ruoyi-common/pom.xml"), "<project><packaging>pom</packaging></project>"),
            (file("ruoyi-modules/ruoyi-chat/pom.xml"), "<project/>"),
            (file("docs/README.md"), "docs"),
        ];
        let files: Vec<(&str, &str)> = files.iter().map(|(p, t)| (p.as_str(), *t)).collect();
        let dir = project(&files);
        let c = detect(dir.path());
        let module = format!("{prefix}ruoyi-ai/ruoyi-admin");
        let app = find(&c, &format!("application:{module}:org.ruoyi.RuoYiAIApplication"));
        assert_eq!((app.name.as_str(), app.kind.as_str()), ("RuoYiAIApplication", "spring-boot"), "{prefix}");
        assert_eq!((app.cwd.as_deref(), app.extras.module.as_deref()), (None, Some(module.as_str())), "{prefix}");
        assert!(ids(&c).contains(&format!("maven:spring-boot:run:{prefix}ruoyi-ai").as_str()), "{prefix}");
    }
}

#[test]
fn a_large_common_module_does_not_starve_later_app_modules() {
    // More source files than one scan budget in `a-common` (no app class): the app in `b-app` must still be found.
    let mut files: Vec<(String, String)> = vec![
        ("pom.xml".into(), "<project><modules><module>a-common</module><module>b-app</module></modules></project>".into()),
        ("a-common/pom.xml".into(), BOOT_POM.into()),
        ("b-app/pom.xml".into(), BOOT_POM.into()),
        (
            "b-app/src/main/java/demo/App.java".into(),
            "package demo;\n@SpringBootApplication\npublic class App {\n  public static void main(String[] args) {}\n}\n".into(),
        ),
    ];
    for i in 0..401 {
        files.push((format!("a-common/src/main/java/demo/C{i}.java"), format!("package demo;\nclass C{i} {{}}\n")));
    }
    let dir = tempfile::tempdir().unwrap();
    for (path, content) in &files {
        let p = dir.path().join(path);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, content).unwrap();
    }
    let configs = detect(dir.path());
    let app = find(&configs, "application:b-app:demo.App");
    assert_eq!(app.kind, "spring-boot");
}

#[test]
fn nested_builds_of_every_kind_and_depth() {
    let dir = project(&[
        ("services/api/settings.gradle.kts", "include(\"app\")"),
        ("services/api/gradlew", "#!/bin/sh"),
        ("services/api/app/build.gradle.kts", "plugins { id(\"org.springframework.boot\") version \"3.3.0\" }\n"),
        (
            "services/api/app/src/main/kotlin/com/acme/Api.kt",
            "package com.acme\n\n@SpringBootApplication\nclass Api\n\nfun main(args: Array<String>) {\n    runApplication<Api>(*args)\n}\n",
        ),
        ("billing/pom.xml", BOOT_POM),
        ("billing/mvnw", "#!/bin/sh"),
        (
            "billing/src/main/java/Billing.java",
            "@SpringBootApplication\nclass Billing { public static void main(String[] a) {} }",
        ),
        // Deeper than a build is looked for.
        ("a/b/c/d/pom.xml", "<project/>"),
        // Build output and sources are not searched.
        ("web/node_modules/x/pom.xml", "<project/>"),
        ("tool/src/pom.xml", "<project/>"),
    ]);
    let c = detect(dir.path());
    let boot = find(&c, "gradle:bootRun:services/api");
    assert_eq!(boot.name, "services/api: gradle bootRun");
    assert_eq!(boot.cwd.as_deref(), Some(Path::new("services/api")));
    if cfg!(unix) {
        assert_eq!(cmdline(boot), "./gradlew bootRun");
        assert_eq!(cmdline(find(&c, "maven:package:billing")), "./mvnw package");
    }
    assert!(find(&c, "gradle:test:services/api").is_test);
    let api = find(&c, "application:services/api/app:com.acme.ApiKt");
    assert_eq!((api.cwd.as_deref(), api.extras.module.as_deref()), (None, Some("services/api/app")));
    let billing = find(&c, "application:billing:Billing");
    assert_eq!((billing.cwd.as_deref(), billing.extras.module.as_deref()), (None, Some("billing")));
    let builds: Vec<&str> =
        ids(&c).into_iter().filter(|id| id.starts_with("maven:package") || id.starts_with("gradle:build")).collect();
    assert_eq!(builds, ["gradle:build:services/api", "maven:package:billing", "maven:package:tool/src"]);
    let model = ide_build::load(dir.path(), &dir.path().join("cache"), None);
    for config in c.iter().filter(|c| c.kind == "gradle") {
        let cwd = config.cwd.as_deref().unwrap();
        assert!(model.gradle.iter().any(|g| Path::new(&g.dir) == cwd), "{} has no build model", config.id);
    }
    let plan = ide_build::compile::plan(
        dir.path(),
        &model,
        ide_build::compile::BuildKind::Build,
        Some(&dir.path().join("services/api/app/src/main/kotlin/com/acme/Api.kt")),
        None,
        None,
        &ide_core::CancellationToken::new(),
    )
    .unwrap();
    assert_eq!(plan.steps[0].cwd, dir.path().join("services/api"));
    assert_eq!(plan.steps[0].args, ["--console=plain", ":app:classes", ":app:testClasses"]);
}

#[test]
fn a_root_build_disables_the_nested_scan() {
    let dir = project(&[
        ("pom.xml", BOOT_POM),
        (
            "src/main/java/demo/App.java",
            "package demo;\n@SpringBootApplication public class App {\n  public static void main(String[] args) {}\n}\n",
        ),
        ("tools/gen/pom.xml", "<project/>"),
    ]);
    let c = detect(dir.path());
    assert!(ids(&c).contains(&"maven:package"));
    assert!(!ids(&c).iter().any(|id| id.contains("tools")));
    let app = find(&c, "application:demo.App");
    assert_eq!(app.cwd, None);
}

#[test]
fn spring_boot_uses_kotlin_file_facade_names() {
    for (file, annotation, facade) in [
        ("order-service.kt", "", "Order_serviceKt"),
        ("9lives.kt", "", "_9livesKt"),
        ("écho.v2.kt", "", "Écho_v2Kt"),
        ("app-main.kt", "@file:JvmName(\"Launcher\")", "Launcher"),
    ] {
        let source = format!("{annotation}\npackage demo\n@SpringBootApplication\nclass App\nfun main() {{}}\n");
        let dir = project(&[("pom.xml", BOOT_POM), (&format!("src/main/kotlin/demo/{file}"), &source)]);
        let configs = detect(dir.path());
        let app = find(&configs, &format!("application:demo.{facade}"));
        assert_eq!(app.kind, "spring-boot");
        assert_eq!(cmdline(app), format!("java -cp ${{classpath}} demo.{facade}"));
    }
}

#[test]
fn spring_boot_applications_need_spring_boot_and_a_main() {
    let main =
        "package demo;\n@SpringBootApplication\npublic class App {\n  public static void main(String[] args) {}\n}\n";
    // A module without Spring Boot in its build, a configuration class without `main`, the
    // annotation in a comment, a parent POM.
    let dir = project(&[
        ("plain/pom.xml", "<project><dependencies>commons-lang3</dependencies></project>"),
        ("plain/src/main/java/demo/App.java", main),
        ("svc/pom.xml", BOOT_POM),
        ("svc/src/main/java/demo/Config.java", "package demo;\n@SpringBootApplication\npublic class Config {}\n"),
        (
            "svc/src/main/java/demo/Old.java",
            "package demo;\n// @SpringBootApplication\nclass Old { public static void main(String[] a) {} }\n",
        ),
        ("gr/build.gradle", "dependencies { implementation 'com.google.guava:guava:33.0.0-jre' }\n"),
        ("gr/src/main/java/demo/App.java", main),
    ]);
    let c = detect(dir.path());
    assert!(!c.iter().any(|c| c.kind == "spring-boot"), "{:?}", ids(&c));
}

/// Spring Boot on the classpath is enough, as for IntelliJ IDEA: a module depending on a
/// starter (directly or through its parent POM) without the packaging plugin, and Gradle's
/// dependency on `org.springframework.boot:…`.
#[test]
fn spring_boot_applications_without_the_plugin() {
    let main =
        "package demo;\n@SpringBootApplication\npublic class App {\n  public static void main(String[] args) {}\n}\n";
    let dir = project(&[
        (
            "lib/pom.xml",
            "<project><dependencies><dependency><groupId>org.springframework.boot</groupId>\
                         <artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>",
        ),
        ("lib/src/main/java/demo/App.java", main),
        ("gr/build.gradle", "dependencies { implementation 'org.springframework.boot:spring-boot-starter' }\n"),
        ("gr/src/main/java/demo/App.java", main),
    ]);
    let c = detect(dir.path());
    assert_eq!(find(&c, "application:lib:demo.App").kind, "spring-boot");
    assert_eq!(find(&c, "application:gr:demo.App").kind, "spring-boot");

    let parent = "<project><packaging>pom</packaging><modules><module>job</module></modules>\
                  <parent><groupId>org.springframework.boot</groupId>\
                  <artifactId>spring-boot-starter-parent</artifactId></parent></project>";
    let dir = project(&[
        ("pom.xml", parent),
        ("job/pom.xml", "<project><artifactId>job</artifactId></project>"),
        ("job/src/main/java/demo/App.java", main),
    ]);
    assert_eq!(find(&detect(dir.path()), "application:job:demo.App").kind, "spring-boot");
}

#[test]
fn spring_boot_modules_inherit_the_plugin_from_their_parent_build() {
    let main = |pkg: &str, ann: &str, cls: &str| {
        format!("package {pkg};\n{ann}\npublic class {cls} {{\n  public static void main(String[] a) {{}}\n}}\n")
    };
    let parent = "<project><packaging>pom</packaging><modules><module>order</module><module>user</module>\
                  <module>gateway</module></modules><build><plugins><plugin>\
                  <artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>";
    let order = main("shop.order", "@SpringBootApplication", "OrderApp");
    let user = main("shop.user", "@SpringCloudApplication", "UserApp");
    // A project annotation carrying @SpringBootApplication, declared in another module.
    let gateway = main("shop.gateway", "@ShopApplication", "GatewayApp")
        .replace("package shop.gateway;\n", "package shop.gateway;\nimport shop.common.ShopApplication;\n");
    let annotation = "package shop.common;\n\nimport org.springframework.boot.autoconfigure.SpringBootApplication;\n\
                      @Target(ElementType.TYPE)\n@SpringBootApplication\npublic @interface ShopApplication {}\n";
    let files = [
        ("pom.xml", parent.to_owned()),
        ("order/pom.xml", "<project><artifactId>order</artifactId></project>".to_owned()),
        ("order/src/main/java/shop/order/OrderApp.java", order),
        ("user/pom.xml", "<project><artifactId>user</artifactId></project>".to_owned()),
        ("user/src/main/java/shop/user/UserApp.java", user),
        ("gateway/pom.xml", "<project><artifactId>gateway</artifactId></project>".to_owned()),
        ("gateway/src/main/java/shop/gateway/GatewayApp.java", gateway),
        ("common/src/main/java/shop/common/ShopApplication.java", annotation.to_owned()),
    ];
    let files: Vec<(&str, &str)> = files.iter().map(|(p, t)| (*p, t.as_str())).collect();
    let c = detect(project(&files).path());
    for id in [
        "application:order:shop.order.OrderApp",
        "application:user:shop.user.UserApp",
        "application:gateway:shop.gateway.GatewayApp",
    ] {
        assert_eq!(find(&c, id).kind, "spring-boot", "{id}");
    }

    // A parent that only manages the plugin doesn't apply it; Gradle applies it from `subprojects`.
    let dir = project(&[
        ("pom.xml", PARENT_POM),
        ("app/pom.xml", "<project/>"),
        ("app/src/main/java/demo/App.java", &main("demo", "@SpringBootApplication", "App")),
    ]);
    assert!(!detect(dir.path()).iter().any(|c| c.kind == "spring-boot"));
    let dir = project(&[
        ("settings.gradle", "include 'app'\n"),
        ("build.gradle", "subprojects {\n  apply plugin: 'org.springframework.boot'\n}\n"),
        ("app/build.gradle", "dependencies {}\n"),
        ("app/src/main/java/demo/App.java", &main("demo", "@SpringBootApplication", "App")),
    ]);
    assert_eq!(find(&detect(dir.path()), "application:app:demo.App").kind, "spring-boot");
}

#[test]
fn go_projects() {
    let dir = project(&[
        ("go.mod", "module example.com/x\n"),
        ("main.go", "// comment\npackage main\n\nfunc main() {}\n"),
        ("main_test.go", "package main\n"),
        ("cmd/server/main.go", "package main\n"),
        ("cmd/lib/lib.go", "package lib\n"),
    ]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["go:run", "go:run:server", "go:test"]);
    assert_eq!(cmdline(find(&c, "go:run:server")), "go run ./cmd/server");
    assert_eq!(cmdline(find(&c, "go:test")), "go test ./...");
    assert!(find(&c, "go:test").is_test);
    assert_eq!(find(&c, "go:run").debug_adapter.as_deref(), Some("delve"));

    let dir = project(&[("go.mod", "module x\n"), ("lib.go", "package x\n")]);
    assert_eq!(ids(&detect(dir.path())), ["go:test"]);
}

#[test]
fn nested_go_modules_keep_their_working_directories() {
    let dir = project(&[
        ("Cargo.toml", "[package]\nname = 'workspace'\n"),
        ("fixtures/go-app/go.mod", "module example.com/openidea/notes\n"),
        ("fixtures/go-app/cmd/server/main.go", "package main\nfunc main() {}\n"),
        ("services/backend/api/go.mod", "module example.com/api\n"),
        ("services/backend/api/main.go", "package main\nfunc main() {}\n"),
        ("fixtures/go-app/nested/go.mod", "module ignored\n"),
        ("vendor/ignored/go.mod", "module ignored\n"),
        ("node_modules/ignored/go.mod", "module ignored\n"),
        ("target/ignored/go.mod", "module ignored\n"),
        ("build/ignored/go.mod", "module ignored\n"),
        ("dist/ignored/go.mod", "module ignored\n"),
        (".hidden/ignored/go.mod", "module ignored\n"),
    ]);
    let configs = detect(dir.path());
    let go: Vec<_> = configs.iter().filter(|c| c.kind == "go").map(|c| c.id.as_str()).collect();
    assert_eq!(
        go,
        [
            "go:run:server:fixtures/go-app",
            "go:test:fixtures/go-app",
            "go:test:fixtures/go-app/nested",
            "go:run:services/backend/api",
            "go:test:services/backend/api",
        ]
    );
    let run = find(&configs, "go:run:server:fixtures/go-app");
    assert_eq!(cmdline(run), "go run ./cmd/server");
    assert_eq!(run.cwd.as_deref(), Some(Path::new("fixtures/go-app")));
    let test = find(&configs, "go:test:services/backend/api");
    assert_eq!(test.cwd.as_deref(), Some(Path::new("services/backend/api")));
}

#[test]
fn go_modules_below_source_trees_and_nested_services_keep_their_own_configs() {
    let dir = project(&[
        ("shared/go.mod", "module example.com/shared\n"),
        ("services/team/notes/api/go.mod", "module example.com/api\n"),
        ("services/team/notes/api/cmd/server/main.go", "package main\nfunc main() {}\n"),
        ("services/team/notes/api/src/plugins/a/b/c/go.mod", "module example.com/nested\n"),
        ("src/example.com/org/services/mail/go.mod", "module example.com/mail\n"),
        ("src/example.com/org/services/mail/main.go", "package main\nfunc main() {}\n"),
        ("src/example.com/org/excluded/a/go.mod", "module example.com/excluded\n"),
        ("services/team/notes/api/vendor/ignored/go.mod", "module ignored\n"),
        ("services/team/notes/api/.hidden/go.mod", "module ignored\n"),
    ]);
    let configs = ide_run::detect_with_cmake_skipping(
        dir.path(),
        None,
        &Default::default(),
        &[],
        &|path| path.ends_with("excluded"),
        &[],
    );
    assert_eq!(
        ids(&configs),
        [
            "go:run:server:services/team/notes/api",
            "go:test:services/team/notes/api",
            "go:test:services/team/notes/api/src/plugins/a/b/c",
            "go:test:shared",
            "go:run:src/example.com/org/services/mail",
            "go:test:src/example.com/org/services/mail",
        ]
    );
    let run = find(&configs, "go:run:server:services/team/notes/api");
    assert_eq!(cmdline(run), "go run ./cmd/server");
    assert_eq!(run.cwd.as_deref(), Some(Path::new("services/team/notes/api")));
    assert_eq!(run.debug_adapter.as_deref(), Some("delve"));
}

#[test]
fn go_discovery_finds_a_deep_module_without_any_shallow_go_files() {
    let dir = project(&[("org/app/backend/api/v2/go.mod", "module example.com/api/v2\n")]);
    assert_eq!(ids(&detect(dir.path())), ["go:test:org/app/backend/api/v2"]);
}

#[test]
fn go_commands_belong_to_the_nearest_module_and_respect_exclusions() {
    let dir = project(&[
        ("go.mod", "module example.com/root\n"),
        ("cmd/worker/go.mod", "module example.com/worker\n"),
        ("cmd/worker/main.go", "package main\nfunc main() {}\n"),
        ("cmd/excluded/main.go", "package main\nfunc main() {}\n"),
    ]);
    let configs = ide_run::detect_with_cmake_skipping(
        dir.path(),
        None,
        &Default::default(),
        &[],
        &|path| path.ends_with("excluded"),
        &[],
    );
    assert_eq!(ids(&configs), ["go:test", "go:run:cmd/worker", "go:test:cmd/worker"]);
    assert_eq!(cmdline(find(&configs, "go:run:cmd/worker")), "go run .");
}

#[cfg(unix)]
#[test]
fn nested_go_discovery_does_not_follow_symlinks() {
    let dir = project(&[("real/go.mod", "module real\n")]);
    std::os::unix::fs::symlink(dir.path().join("real"), dir.path().join("alias")).unwrap();
    assert_eq!(ids(&detect(dir.path())), ["go:test:real"]);
}

#[test]
fn python_projects() {
    let dir = project(&[
        ("pyproject.toml", "[tool.pytest.ini_options]\naddopts = \"-q\"\n"),
        ("uv.lock", ""),
        ("src/mypkg/__init__.py", ""),
        ("src/mypkg/__main__.py", ""),
        ("manage.py", ""),
    ]);
    let c = detect(dir.path());
    // pytest stays ahead of `manage.py test`: the first test configuration is the default for context runs.
    assert_eq!(ids(&c), ["django:runserver", "python:module:mypkg", "pytest", "django:test"]);
    let pytest = find(&c, "pytest");
    assert_eq!(cmdline(pytest), "uv run pytest");
    assert!(pytest.is_test);
    assert_eq!(pytest.debug_adapter.as_deref(), Some("debugpy"));
    assert_eq!(cmdline(find(&c, "python:module:mypkg")), "uv run python -m mypkg");
    assert_eq!(cmdline(find(&c, "django:runserver")), "uv run python manage.py runserver");
    assert_eq!(find(&c, "django:runserver").kind, "django");
    let django = find(&c, "django:test");
    assert_eq!(cmdline(django), "uv run python manage.py test");
    assert_eq!(django.kind, "django-test");
    assert!(django.is_test);
    assert_eq!(django.debug_adapter.as_deref(), Some("debugpy"));

    let dir = project(&[("pytest.ini", "[pytest]\n"), ("poetry.lock", "")]);
    assert_eq!(cmdline(find(&detect(dir.path()), "pytest")), "poetry run pytest");

    let dir = project(&[("setup.cfg", "[tool:pytest]\ntestpaths = tests\n")]);
    assert_eq!(cmdline(find(&detect(dir.path()), "pytest")), "pytest");

    let dir = project(&[("requirements.txt", "requests\n"), ("app/__main__.py", "")]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["python:module:app"]);
}

#[test]
fn flask_and_fastapi_apps() {
    let python = if cfg!(windows) { "python" } else { "python3" };
    let dir =
        project(&[("requirements.txt", "flask\n"), ("app.py", "from flask import Flask\n\napp = Flask(__name__)\n")]);
    let c = detect(dir.path());
    let flask = find(&c, "flask:app");
    // `FLASK_APP` / `FLASK_DEBUG` rather than `--app` / `--debug`, which Flask before 2.2 rejects.
    assert_eq!(cmdline(flask), format!("{python} -m flask run"));
    assert_eq!(flask.env.get("FLASK_APP").map(String::as_str), Some("app"));
    assert_eq!(flask.env.get("FLASK_DEBUG").map(String::as_str), Some("1"));
    assert_eq!(flask.kind, "flask");
    assert_eq!(flask.debug_adapter.as_deref(), Some("debugpy"));

    // `flask.Flask(…)` and a src layout.
    let dir = project(&[("requirements.txt", ""), ("src/main.py", "import flask\nserver = flask.Flask(__name__)\n")]);
    let c = detect(dir.path());
    let flask = find(&c, "flask:src/main.py:server");
    assert_eq!(flask.env.get("FLASK_APP").map(String::as_str), Some("src/main.py:server"));
    let dir = project(&[("requirements.txt", ""), ("src/main.py", "import fastapi\napp = fastapi.FastAPI()\n")]);
    let c = detect(dir.path());
    let api = find(&c, "fastapi:src/main:app");
    assert_eq!(cmdline(api), format!("{python} -m uvicorn main:app --reload --app-dir src"));

    let dir = project(&[
        ("pyproject.toml", "[project]\nname = 'api'\n"),
        ("uv.lock", ""),
        ("app/main.py", "from fastapi import FastAPI\n\napi: FastAPI = FastAPI(title='x')\n"),
    ]);
    let c = detect(dir.path());
    let api = find(&c, "fastapi:app.main:api");
    assert_eq!(cmdline(api), "uv run python -m uvicorn app.main:api --reload");
    assert_eq!(api.kind, "fastapi");

    // An app made inside a factory is detected through `module:factory()`, or a module that only imports Flask.
    let dir = project(&[
        ("requirements.txt", ""),
        ("app.py", "from flask import Flask\n\ndef create_app():\n    app = Flask(__name__)\n    return app\n"),
        ("main.py", "import flask\nFlaskApp = 1\n"),
    ]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["flask:app:create_app()"]);
    let flask = find(&c, "flask:app:create_app()");
    assert_eq!(cmdline(flask), format!("{python} -m flask run"));
    assert_eq!(flask.env.get("FLASK_APP").map(String::as_str), Some("app:create_app()"));
    assert_eq!(flask.env.get("FLASK_DEBUG").map(String::as_str), Some("1"));
    assert_eq!(flask.kind, "flask");
    assert_eq!(flask.debug_adapter.as_deref(), Some("debugpy"));
}

#[test]
fn flask_and_fastapi_factories() {
    let python = if cfg!(windows) { "python" } else { "python3" };

    // Flask factories: `create_app` in app.py and `make_app` returning `application` under src/.
    let dir = project(&[
        ("requirements.txt", "flask\n"),
        (
            "src/main.py",
            concat!(
                "from flask import Flask\n\n\n",
                "def make_app():\n",
                "    application = Flask(__name__)\n",
                "    return application\n",
            ),
        ),
    ]);
    let c = detect(dir.path());
    let flask = find(&c, "flask:src/main.py:make_app()");
    assert_eq!(cmdline(flask), format!("{python} -m flask run"));
    assert_eq!(flask.env.get("FLASK_APP").map(String::as_str), Some("src/main.py:make_app()"));
    assert_eq!(flask.env.get("FLASK_DEBUG").map(String::as_str), Some("1"));

    // FastAPI factory returning the instance directly: uvicorn needs `--factory`.
    let dir = project(&[
        ("pyproject.toml", "[project]\nname = 'api'\n"),
        ("uv.lock", ""),
        ("main.py", "from fastapi import FastAPI\n\n\ndef create_app():\n    return FastAPI()\n"),
    ]);
    let c = detect(dir.path());
    let api = find(&c, "fastapi:main:create_app");
    assert_eq!(cmdline(api), "uv run python -m uvicorn main:create_app --factory --reload");
    assert_eq!(api.name, "uvicorn main:create_app");
    assert_eq!(api.kind, "fastapi");
    assert_eq!(api.debug_adapter.as_deref(), Some("debugpy"));

    let dir = project(&[
        ("requirements.txt", ""),
        ("src/app/main.py", "import fastapi\n\n\ndef create_app():\n    app = fastapi.FastAPI()\n    return app\n"),
    ]);
    let c = detect(dir.path());
    let api = find(&c, "fastapi:src/app.main:create_app");
    assert_eq!(cmdline(api), format!("{python} -m uvicorn app.main:create_app --factory --reload --app-dir src"));

    // A factory that also returns something else is not detected.
    let dir = project(&[
        ("requirements.txt", ""),
        (
            "app.py",
            concat!(
                "from flask import Flask\n\n\n",
                "def create_app(debug=False):\n",
                "    app = Flask(__name__)\n",
                "    if debug:\n",
                "        return None\n",
                "    return app\n",
            ),
        ),
    ]);
    assert!(detect(dir.path()).iter().all(|c| c.kind != "flask"));

    // An explicit module-level assignment wins over a factory in the same or an earlier file.
    let dir = project(&[
        ("requirements.txt", ""),
        ("app.py", "from flask import Flask\n\n\ndef create_app():\n    app = Flask(__name__)\n    return app\n"),
        ("main.py", "from flask import Flask\n\napp = Flask(__name__)\n"),
    ]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["flask:main"]);
    assert_eq!(find(&c, "flask:main").env.get("FLASK_APP").map(String::as_str), Some("main"));

    let dir = project(&[
        ("requirements.txt", ""),
        (
            "app.py",
            concat!(
                "from flask import Flask\n\n",
                "app = Flask(__name__)\n\n\n",
                "def create_app():\n",
                "    app = Flask(__name__)\n",
                "    return app\n",
            ),
        ),
    ]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["flask:app"]);
}

#[test]
fn python_unittest_projects() {
    const UNITTEST: &str = "import unittest\n\nclass T(unittest.TestCase):\n    pass\n";
    // The standard library's unittest and no pytest: `python -m unittest`.
    let dir = project(&[("pyproject.toml", "[project]\nname = 'x'\n"), ("tests/test_x.py", UNITTEST)]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["unittest"]);
    let unittest = find(&c, "unittest");
    let python = if cfg!(windows) { "python" } else { "python3" };
    assert_eq!(cmdline(unittest), format!("{python} -m unittest"));
    assert!(unittest.is_test);
    assert_eq!(unittest.debug_adapter.as_deref(), Some("debugpy"));
    let dir = project(&[("requirements.txt", ""), ("test_app.py", UNITTEST)]);
    assert_eq!(ids(&detect(dir.path())), ["unittest"]);
    // A module that imports pytest, a `tests` folder of pytest-style tests, or Django: as before.
    let dir = project(&[
        ("pyproject.toml", "[project]\nname = 'x'\n"),
        ("tests/test_x.py", UNITTEST),
        ("tests/test_y.py", "import pytest\n"),
    ]);
    assert_eq!(ids(&detect(dir.path())), ["pytest"]);
    let dir =
        project(&[("pyproject.toml", "[project]\nname = 'x'\n"), ("tests/test_x.py", "def test_x():\n    assert 1\n")]);
    assert_eq!(ids(&detect(dir.path())), ["pytest"]);
    let dir = project(&[("manage.py", ""), ("shop/tests.py", UNITTEST), ("test_x.py", UNITTEST)]);
    assert_eq!(ids(&detect(dir.path())), ["django:runserver", "django:test"]);
}

#[cfg(unix)]
#[test]
fn python_virtualenv() {
    let dir = project(&[("tox.ini", ""), (".venv/bin/python", ""), (".venv/bin/pytest", ""), ("manage.py", "")]);
    let c = detect(dir.path());
    assert_eq!(cmdline(find(&c, "pytest")), ".venv/bin/pytest");
    assert_eq!(cmdline(find(&c, "django:runserver")), ".venv/bin/python manage.py runserver");
    assert_eq!(cmdline(find(&c, "django:test")), ".venv/bin/python manage.py test");
}

#[cfg(unix)]
#[test]
fn bare_virtualenv_marks_a_python_project() {
    // No packaging files: the venv alone says which interpreter / pytest to use.
    let dir = project(&[(".venv/bin/python", ""), (".venv/bin/pytest", ""), ("worker/test_w.py", "")]);
    assert_eq!(cmdline(find(&detect(dir.path()), "pytest")), ".venv/bin/pytest");
    let dir = project(&[(".venv/bin/python", "")]);
    assert!(detect(dir.path()).is_empty());
}

#[test]
fn makefile_targets() {
    let makefile = "\
CC := gcc
VERSION = 1.0:beta
.PHONY: all test clean
export PATH := $(PATH)

all: build test
build: main.o
\tgcc -o app main.o
%.o: %.c
\t$(CC) -c $<
test::
\t./run-tests
clean lint: ; rm -rf out
$(OUT)/x: y
out/file: z
define TEMPLATE
inner: x
endef
# comment: no
";
    let dir = project(&[("Makefile", makefile)]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["make:all", "make:build", "make:test", "make:clean", "make:lint"]);
    assert_eq!(cmdline(find(&c, "make:build")), "make build");
    assert!(find(&c, "make:test").is_test);
}

#[test]
fn deno_tasks() {
    let dir = project(&[(
        "deno.jsonc",
        "{\n  // tasks\n  \"tasks\": {\n    \"dev\": \"deno run -A main.ts\", /* inline */\n    \"test\": \"deno test\",\n  },\n  \"url\": \"https://x.dev//y\"\n}\n",
    )]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["deno:dev", "deno:test"]);
    assert_eq!(cmdline(&c[0]), "deno task dev");
    assert!(c[1].is_test);
}

#[test]
fn godot_projects_run_their_main_scene() {
    let dir = project(&[("project.godot", "config_version=5\n"), ("demo/project.godot", "config_version=5\n")]);
    let c = detect(dir.path());
    let root = find(&c, "godot:project");
    assert_eq!((root.name.as_str(), root.kind.as_str()), ("Godot Project", "godot"));
    assert_eq!(cmdline(root), "godot --path .");
    assert_eq!(root.cwd, None);
    assert_eq!(root.debug_adapter.as_deref(), Some("godot"));
    let demo = find(&c, "godot:project:demo");
    assert_eq!(demo.name, "Godot Project (demo)");
    assert_eq!(demo.cwd, Some(std::path::PathBuf::from("demo").into()));
    assert!(detect(project(&[("main.gd", "extends Node\n")]).path()).is_empty());
}

#[test]
fn flutter_apps_run_their_entry_point() {
    let pubspec = "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n";
    let dir = project(&[("pubspec.yaml", pubspec), ("lib/main.dart", "void main() {}\n")]);
    let c = detect(dir.path());
    let app = find(&c, "flutter:run");
    assert_eq!(app.kind, "flutter");
    assert_eq!(cmdline(app), "flutter run -t lib/main.dart");
    assert_eq!(app.debug_adapter.as_deref(), Some("dart"));
    // A Flutter package has no app to start, and a Dart package no Flutter.
    assert!(detect(project(&[("pubspec.yaml", pubspec), ("lib/widgets.dart", "")]).path()).is_empty());
    assert!(detect(project(&[("pubspec.yaml", "name: tool\n"), ("lib/main.dart", "")]).path()).is_empty());
}

#[test]
fn just_recipes() {
    let justfile = "\
set shell := [\"bash\", \"-c\"]
alias b := build
version := \"1.0\"
export RUST_LOG := \"info\"

# Build it
build target='debug':
    cargo build
@test *args: build
    cargo test {{args}}
_hidden:
    echo
[private]
secret:
    echo
serve port=\"8080\": (build \"release\")
    ./serve
";
    let dir = project(&[("justfile", justfile)]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["just:build", "just:test", "just:serve"]);
    assert_eq!(cmdline(&c[1]), "just test");
    assert!(c[1].is_test);
}

#[test]
fn ordering_is_stable_across_ecosystems() {
    let dir = project(&[
        ("Makefile", "all:\n"),
        ("package.json", r#"{"scripts":{"dev":"x"}}"#),
        ("Cargo.toml", "[package]\nname = \"a\"\n"),
        ("src/main.rs", ""),
        ("go.mod", "module a\n"),
    ]);
    let first = ids(&detect(dir.path())).into_iter().map(str::to_owned).collect::<Vec<_>>();
    assert_eq!(first, ["npm:dev", "cargo:run:a", "cargo:test", "cargo:build", "go:test", "make:all"]);
    for _ in 0..3 {
        assert_eq!(detect(dir.path()).iter().map(|c| c.id.clone()).collect::<Vec<_>>(), first);
    }
    assert!(detect(dir.path()).iter().all(|c| c.detected));
}

#[test]
fn nested_packages_in_polyglot_repo() {
    let dir = project(&[
        ("Makefile", "all:\n\techo\n"),
        ("web/package.json", r#"{"scripts":{"dev":"vite","test":"vitest"}}"#),
        ("web/pnpm-lock.yaml", ""),
        ("api/go.mod", "module x\n"),
        ("api/main.go", "package main\nfunc main() {}\n"),
        ("node_modules/x/package.json", r#"{"scripts":{"no":"x"}}"#),
    ]);
    let c = detect(dir.path());
    let dev = find(&c, "npm:web:dev");
    assert_eq!(cmdline(dev), "pnpm run dev");
    assert_eq!(dev.cwd.as_deref(), Some(Path::new("web")));
    assert_eq!(dev.name, "web: pnpm run dev");
    assert!(find(&c, "npm:web:test").is_test);
    let run = find(&c, "go:run:api");
    assert_eq!(run.cwd.as_deref(), Some(Path::new("api")));
    assert_eq!(run.name, "api: go run .");
    let test = find(&c, "go:test:api");
    assert!(test.is_test);
    assert_eq!(cmdline(test), "go test ./...");
    assert!(!ids(&c).iter().any(|id| id.contains("no")));
}

#[test]
fn independent_packages_remain_visible_under_a_root_package() {
    let dir = project(&[
        ("package.json", r#"{"scripts":{"build":"tsc"}}"#),
        ("tools/package.json", r#"{"scripts":{"gen":"x"}}"#),
        ("go.mod", "module x\n"),
        ("svc/go.mod", "module y\n"),
    ]);
    let c = detect(dir.path());
    assert!(ids(&c).contains(&"npm:tools:gen"));
    assert!(ids(&c).contains(&"go:test"));
    assert!(ids(&c).contains(&"go:test:svc"));
}

#[test]
fn cmake_detection_is_read_only_and_preserves_existing_build_directories() {
    let dir = project(&[
        ("CMakeLists.txt", "project(demo)"),
        ("cmake-build-debug/CMakeCache.txt", "CMAKE_CONFIGURATION_TYPES:STRING=Release;RelWithDebInfo\n"),
    ]);
    let configs = detect(dir.path());
    let configure = find(&configs, "cmake:cmake-build-debug:configure");
    assert_eq!(configure.args, ["-S", ".", "-B", "cmake-build-debug", "-DCMAKE_EXPORT_COMPILE_COMMANDS=ON"]);
    assert!(!dir.path().join("build").exists());
    assert!(!dir.path().join("cmake-build-debug/.cmake").exists());
    let build = find(&configs, "cmake:cmake-build-debug:build");
    // Configured by another tool, without File API reply: configure again to learn the targets.
    assert_eq!(build.extras.before_launch[0].target, configure.id);
    assert_eq!(configure.extras.params["cmakeNeedsConfigure"], "true");
    assert!(build.args.windows(2).any(|a| a == ["--config", "Release"]));
    let test = find(&configs, "cmake:cmake-build-debug:test");
    assert_eq!(test.extras.before_launch[0].target, build.id);
    cmake_reply(dir.path(), "cmake-build-debug", &[("Release", &[])]);
    let configs = detect(dir.path());
    let build = find(&configs, "cmake:cmake-build-debug:build");
    assert!(build.extras.before_launch.is_empty(), "a configured build regenerates by itself");
    assert!(!find(&configs, "cmake:cmake-build-debug:configure").extras.params.contains_key("cmakeNeedsConfigure"));
}

fn cmake_reply(root: &Path, dir: &str, configurations: &[(&str, &[&str])]) {
    let reply = root.join(dir).join(".cmake/api/v1/reply");
    fs::create_dir_all(&reply).unwrap();
    fs::write(root.join(dir).join("CMakeCache.txt"), "").unwrap();
    let write = |name: &str, value: serde_json::Value| fs::write(reply.join(name), value.to_string()).unwrap();
    write(
        "index-1.json",
        serde_json::json!({
            "objects": [{"kind": "codemodel", "version": {"major": 2}, "jsonFile": "model.json"}]
        }),
    );
    let configurations: Vec<_> = configurations
        .iter()
        .map(|(configuration, targets)| {
            let targets: Vec<_> = targets
                .iter()
                .map(|target| {
                    let file = format!("{configuration}-{target}.json");
                    write(
                        &file,
                        serde_json::json!({
                            "name": target, "type": "EXECUTABLE", "artifacts": [{"path": target}]
                        }),
                    );
                    serde_json::json!({"jsonFile": file})
                })
                .collect();
            serde_json::json!({"name": configuration, "targets": targets})
        })
        .collect();
    write("model.json", serde_json::json!({"paths": {"source": root}, "configurations": configurations}));
}

#[test]
fn cmake_names_only_include_context_that_distinguishes_duplicates() {
    for configuration in ["", "Debug"] {
        let root = project(&[("CMakeLists.txt", "project(demo)")]);
        cmake_reply(root.path(), "build", &[(configuration, &["hello", "other"])]);
        let single = detect(root.path());
        let expected = [
            "CMake Configure",
            "CMake Build",
            "CTest",
            "CMake Install",
            "Build hello",
            "hello",
            "Build other",
            "other",
        ];
        assert_eq!(single.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), expected);
        assert_eq!(find(&single, &format!("cmake:build:{configuration}:hello")).name, "hello");

        cmake_reply(root.path(), "build-debug", &[(configuration, &["hello", "unique"])]);
        let multiple = detect(root.path());
        let context = if configuration.is_empty() { "build/" } else { "Debug · build/" };
        assert_eq!(find(&multiple, &format!("cmake:build:{configuration}:hello")).name, format!("hello [{context}]"));
        assert_eq!(
            find(&multiple, &format!("cmake:build:{configuration}:hello:build")).name,
            format!("Build hello [{context}]")
        );
        let context = if configuration.is_empty() { "build-debug/" } else { "Debug · build-debug/" };
        assert_eq!(
            find(&multiple, &format!("cmake:build-debug:{configuration}:hello")).name,
            format!("hello [{context}]")
        );
        for (id, name) in [("configure", "CMake Configure"), ("build", "CMake Build"), ("test", "CTest")] {
            for dir in ["build", "build-debug"] {
                assert_eq!(find(&multiple, &format!("cmake:{dir}:{id}")).name, format!("{name} [{dir}/]"));
            }
        }
        assert_eq!(find(&multiple, &format!("cmake:build:{configuration}:other")).name, "other");
        assert_eq!(find(&multiple, &format!("cmake:build-debug:{configuration}:unique")).name, "unique");
        for mut config in single {
            let renamed = find(&multiple, &config.id);
            config.name = renamed.name.clone();
            assert_eq!(&config, renamed, "only names may change when another directory appears");
        }
    }
}

#[test]
fn cmake_multiconfig_names_use_configuration_without_redundant_directory() {
    let root = project(&[("CMakeLists.txt", "project(demo)")]);
    cmake_reply(root.path(), "build", &[("Debug", &["hello"]), ("Release", &["hello"])]);
    let configs = detect(root.path());
    for configuration in ["Debug", "Release"] {
        assert_eq!(
            find(&configs, &format!("cmake:build:{configuration}:hello")).name,
            format!("hello [{configuration}]")
        );
        assert_eq!(
            find(&configs, &format!("cmake:build:{configuration}:hello:build")).name,
            format!("Build hello [{configuration}]")
        );
    }
    assert_eq!(find(&configs, "cmake:build:build").name, "CMake Build");
}

#[test]
fn only_the_active_cmake_profile_is_detected_under_the_same_ids() {
    use ide_core::settings::CMakeProfile;
    let root = project(&[("CMakeLists.txt", "project(demo)")]);
    cmake_reply(root.path(), "out/debug", &[("Debug", &["hello", "build", "configure", "test"])]);
    cmake_reply(root.path(), "out/release", &[("Release", &["hello", "build", "configure", "test"])]);
    let development = CMakeProfile { name: "Development".into(), build_dir: "out/debug".into(), ..Default::default() };
    let production = CMakeProfile {
        name: "Production".into(),
        build_type: "Release".into(),
        build_dir: "out/release".into(),
        ..Default::default()
    };
    // The active profile comes first (`cmake_profiles` puts it there).
    for profiles in [[development.clone(), production.clone()], [production, development]] {
        let configs = ide_run::detect_with_profiles(root.path(), &[], Some(&profiles));
        let active = &profiles[0];
        for (id, name) in [("configure", "CMake Configure"), ("build", "CMake Build"), ("test", "CTest")] {
            assert_eq!(find(&configs, &format!("cmake:profile:{id}")).name, name);
            assert_eq!(find(&configs, &format!("cmake:profile:target:{id}")).name, id);
        }
        let hello = find(&configs, "cmake:profile:target:hello");
        assert_eq!(hello.name, "hello");
        assert!(hello.command.replace('\\', "/").contains(&active.build_dir), "{}", hello.command);
        assert_eq!(hello.extras.params["cmakeProfile"], active.name);
        assert_eq!(find(&configs, "cmake:profile:target:hello:build").name, "Build hello");
        assert!(configs.iter().all(|c| c.extras.params["cmakeProfile"] == active.name));
    }
}

#[test]
fn cmake_configures_before_the_first_build() {
    let dir = project(&[("CMakeLists.txt", "project(demo)")]);
    let configs = detect(dir.path());
    let build = find(&configs, "cmake:build:build");
    assert_eq!(build.extras.before_launch[0].target, "cmake:build:configure");
}

#[test]
fn cmake_builds_ask_for_one_job_per_logical_cpu() {
    let default = ide_core::build_jobs::default_jobs().to_string();
    let jobs = |args: &[String]| {
        let tail = &args[args.len() - 2..];
        assert_eq!(tail[0], "-j", "{args:?}");
        tail[1].clone()
    };
    let dir = project(&[("CMakeLists.txt", "project(demo)")]);
    cmake_reply(dir.path(), "build", &[("Debug", &["hello"])]);
    let configs = detect(dir.path());
    assert_eq!(jobs(&find(&configs, "cmake:build:build").args), default);
    let target = find(&configs, "cmake:build:Debug:hello:build");
    assert_eq!(jobs(&target.args), default);
    assert!(
        !find(&configs, "cmake:build:test").args.iter().any(|arg| arg == "-j"),
        "CTest runs the build itself; it is not a compiler build"
    );
}

#[test]
fn cmake_ignores_malformed_file_api_replies() {
    let dir = project(&[
        ("CMakeLists.txt", "project(demo)"),
        ("build/CMakeCache.txt", ""),
        ("build/.cmake/api/v1/reply/index-1.json", "not JSON"),
    ]);
    let configs = detect(dir.path());
    assert_eq!(configs.iter().filter(|c| c.kind == "cmake").count(), 4);
    assert!(!configs.iter().any(|c| c.kind == "cmake-application"));
}

#[test]
fn go_work_members_define_configs_including_deep_and_quoted_directories() {
    let dir = project(&[
        (
            "go.work",
            "go 1.22\n// use ./ignored\nuse (\n ./apps/deep/server // member\n \"./module with spaces\"\n)\nuse ./apps/deep/server\n",
        ),
        ("apps/deep/server/go.mod", "module example.com/server\ngo 1.22\n"),
        ("apps/deep/server/main.go", "package main\nfunc main() {}"),
        ("module with spaces/go.mod", "module example.com/lib\ngo 1.22\n"),
        ("ignored/go.mod", "module example.com/ignored\ngo 1.22\n"),
    ]);
    let configs = detect(dir.path());
    assert_eq!(configs.iter().filter(|c| c.kind == "go" && c.is_test).count(), 2);
    assert_eq!(find(&configs, "go:run:apps/deep/server").cwd.as_deref(), Some(Path::new("apps/deep/server")));
    assert!(configs.iter().all(|c| !c.id.contains("ignored")));
    assert!(configs.iter().any(|c| c.id == "go:test:module with spaces"));
}

#[test]
fn go_work_external_member_has_a_plain_absolute_working_directory() {
    let dir = project(&[
        ("workspace/go.work", "go 1.22\nuse ../external\n"),
        ("external/go.mod", "module example.com/external\ngo 1.22\n"),
        ("external/main.go", "package main\nfunc main() {}"),
    ]);
    let configs = detect(&dir.path().join("workspace"));
    let run = configs.iter().find(|c| c.kind == "go" && !c.is_test).unwrap();
    let cwd = run.cwd.as_deref().unwrap();
    assert_eq!(cwd, ide_core::canonicalize(dir.path().join("external")).unwrap());
    assert!(cwd.is_absolute());
    assert!(!cwd.to_string_lossy().starts_with(r"\\?\"));
}

#[test]
fn go_work_parser_ignores_other_directives_comments_and_malformed_groups() {
    use ide_core::go::work_modules;
    assert_eq!(
        work_modules("replace use => ./not-a-member\n// use ./also-not\nuse ./real\n"),
        vec![std::path::PathBuf::from("./real")]
    );
    assert!(work_modules("use (\n./missing-close\n").is_empty());
    assert!(work_modules("use \"unterminated").is_empty());
}

#[test]
fn go_work_paths_decode_go_string_escapes() {
    use ide_core::go::work_modules;
    for path in [r#""./\u0061pp""#, r#""./\x61pp""#, r#""./\141pp""#, "`./app`"] {
        assert_eq!(work_modules(&format!("use {path}\n")), vec![std::path::PathBuf::from("./app")]);
    }
    assert!(work_modules(r#"use "./\qinvalid""#).is_empty());
}

#[test]
fn go_default_build_output_is_ignored_by_version_control() {
    let dir = project(&[("go.mod", "module x\ngo 1.22\n"), ("main.go", "package main\nfunc main() {}")]);
    let mut config = detect(dir.path()).into_iter().find(|c| c.kind == "go" && !c.is_test).unwrap();
    config.extras.params.insert("goKind".into(), "package".into());
    assert!(ide_run::go::plan(dir.path(), &config).unwrap().is_some());
    let ignore = fs::read_to_string(dir.path().join(".openidea/.gitignore")).unwrap();
    assert!(ignore.lines().any(|l| l == "/bin/"), "{ignore}");
}

#[test]
fn cmake_profiles_control_commands_names_and_environment() {
    use ide_core::settings::CMakeProfile;
    let dir = project(&[("CMakeLists.txt", "project(app)")]);
    for generator in ["", "Ninja", "Unix Makefiles", "Ninja Multi-Config", "Visual Studio 17 2022"] {
        let profile = CMakeProfile {
            name: "Production".into(),
            build_type: "Release".into(),
            generator: generator.into(),
            cmake_args: ["-DFEATURE=ON", "-DMESSAGE=two words", "-DQUOTE=\"hello world\"", ""].map(String::from).into(),
            build_dir: "output dir".into(),
            build_args: ["-j", "8", "--", "VERBOSE=1"].map(String::from).into(),
            env: [("MY_ENV".into(), "yes".into())].into(),
            ..Default::default()
        };
        let configs = ide_run::detect_with_profiles(dir.path(), &[], Some(std::slice::from_ref(&profile)));
        let configure = find(&configs, "cmake:profile:configure");
        let mut expected = vec!["-S", ".", "-B", "output dir"];
        if !generator.is_empty() {
            expected.extend(["-G", generator]);
        }
        expected.extend([
            "-DCMAKE_BUILD_TYPE=Release",
            "-DCMAKE_EXPORT_COMPILE_COMMANDS=ON",
            "-DFEATURE=ON",
            "-DMESSAGE=two words",
            "-DQUOTE=\"hello world\"",
            "",
        ]);
        assert_eq!(configure.args, expected);
        assert_eq!(configure.name, "CMake Configure");
        let build = find(&configs, "cmake:profile:build");
        assert_eq!(build.args, ["--build", "output dir", "--config", "Release", "-j", "8", "--", "VERBOSE=1"]);
        assert_eq!(build.extras.before_launch[0].target, configure.id);
        assert!(configs.iter().all(|c| c.env == profile.env));
        // Only the first (active) profile builds.
        let configs = ide_run::detect_with_profiles(dir.path(), &[], Some(&[CMakeProfile::default(), profile]));
        assert_eq!(find(&configs, "cmake:profile:build").args[1], "cmake-build-debug");
        assert!(configs.iter().all(|c| c.extras.params["cmakeProfile"] == "Debug"));
    }
    assert_eq!(ide_run::detect_with_profiles(dir.path(), &[], None), detect(dir.path()));
    assert!(ide_run::detect_with_profiles(dir.path(), &[], Some(&[])).is_empty());
}

#[test]
fn cmake_profile_build_configures_only_without_a_cache() {
    use ide_core::settings::CMakeProfile;
    let root = project(&[("CMakeLists.txt", "project(app)")]);
    for dir in ["", "custom output"] {
        let profile = CMakeProfile { build_dir: dir.into(), generator: "Ninja".into(), ..Default::default() };
        let build_dir = root.path().join(if dir.is_empty() { "cmake-build-debug" } else { dir });
        for cached in [false, true] {
            if cached {
                let relative = build_dir.strip_prefix(root.path()).unwrap().to_string_lossy().into_owned();
                cmake_reply(root.path(), &relative, &[("Debug", &[])]);
                // Generator changes are handled by an explicit Configure, not every Build.
                fs::write(build_dir.join("CMakeCache.txt"), "CMAKE_GENERATOR:INTERNAL=Unix Makefiles\n").unwrap();
            }
            let configs = ide_run::detect_with_profiles(root.path(), &[], Some(std::slice::from_ref(&profile)));
            let build = find(&configs, "cmake:profile:build");
            if cached {
                assert!(build.extras.before_launch.is_empty());
            } else {
                assert_eq!(build.extras.before_launch.len(), 1);
                assert_eq!(build.extras.before_launch[0].target, "cmake:profile:configure");
            }
            assert_eq!(find(&configs, "cmake:profile:test").extras.before_launch[0].target, build.id);
        }
    }
}

#[test]
fn php_phpunit_project() {
    let dir = project(&[
        (
            "composer.json",
            r#"{"require-dev":{"phpunit/phpunit":"^11"},"scripts":{"test":"phpunit","post-install-cmd":"x","lint":"phpcs"}}"#,
        ),
        ("phpunit.xml.dist", "<phpunit/>"),
        ("vendor/bin/phpunit", ""),
        ("vendor/bin/phpunit.bat", ""),
    ]);
    let c = detect(dir.path());
    // The exact order of the composer entries follows serde_json's map iteration
    // order, so only check the set, and that PHPUnit precedes the generic
    // `composer test` so it is the default test runner.
    let ids = ids(&c);
    assert_eq!(
        ids.iter().collect::<std::collections::HashSet<_>>(),
        ["phpunit", "composer:test", "composer:lint"].iter().collect()
    );
    assert!(ids.iter().position(|i| *i == "phpunit") < ids.iter().position(|i| *i == "composer:test"));
    let phpunit = find(&c, "phpunit");
    // Windows runs the `.bat` launcher; the extensionless file is a shebang script.
    assert_eq!(cmdline(phpunit), if cfg!(windows) { "vendor/bin/phpunit.bat" } else { "vendor/bin/phpunit" });
    assert_eq!(phpunit.kind, "phpunit");
    assert!(phpunit.is_test);
    assert_eq!(phpunit.debug_adapter.as_deref(), Some("php-debug"));
    assert!(find(&c, "composer:test").is_test);
    assert!(!find(&c, "composer:lint").is_test);
}

#[test]
fn php_pest_project() {
    let dir = project(&[
        ("composer.json", r#"{"require-dev":{"pestphp/pest":"^3"}}"#),
        ("phpunit.xml", "<phpunit/>"),
        ("vendor/bin/phpunit", ""),
        ("vendor/bin/phpunit.bat", ""),
        ("vendor/bin/pest", ""),
        ("vendor/bin/pest.bat", ""),
    ]);
    let c = detect(dir.path());
    let pest = find(&c, "phpunit");
    assert_eq!(pest.name, "Pest");
    assert_eq!(cmdline(pest), if cfg!(windows) { "vendor/bin/pest.bat" } else { "vendor/bin/pest" });
    assert_eq!(pest.kind, "phpunit");
    assert!(pest.is_test);
    assert_eq!(pest.debug_adapter.as_deref(), Some("php-debug"));
    let dir = project(&[("composer.json", r#"{"require-dev":{"pestphp/pest":"^3"}}"#)]);
    assert_eq!(find(&detect(dir.path()), "phpunit").name, "PHPUnit");
}

#[test]
fn php_framework_servers() {
    // Laravel: `artisan` at the root.
    let dir = project(&[("composer.json", r#"{"require":{"laravel/framework":"^12"}}"#), ("artisan", "")]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["php:artisan-serve"]);
    let serve = find(&c, "php:artisan-serve");
    assert_eq!((serve.kind.as_str(), cmdline(serve).as_str()), ("php", "php artisan serve"));
    assert_eq!(serve.debug_adapter.as_deref(), Some("php-debug"));
    assert!(!serve.is_test);

    // Symfony: the framework bundle, its console and a front controller.
    let symfony = r#"{"require":{"symfony/framework-bundle":"^7.2"}}"#;
    let dir = project(&[("composer.json", symfony), ("bin/console", ""), ("public/index.php", "<?php")]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["php:symfony-serve"]);
    let serve = find(&c, "php:symfony-serve");
    assert_eq!(serve.name, "Symfony server");
    assert_eq!((serve.kind.as_str(), cmdline(serve).as_str()), ("php", "php -S 127.0.0.1:8000 -t public"));
    assert_eq!(serve.debug_adapter.as_deref(), Some("php-debug"));

    // A library that uses the bundle, or a console tool without a front controller, serves nothing.
    for files in [
        &[("composer.json", symfony), ("public/index.php", "<?php")][..],
        &[("composer.json", symfony), ("bin/console", "")][..],
        &[
            ("composer.json", r#"{"require":{"symfony/console":"^7.2"}}"#),
            ("bin/console", ""),
            ("public/index.php", ""),
        ][..],
    ] {
        assert!(detect(project(files).path()).is_empty(), "{files:?}");
    }
}

#[test]
fn php_detection_needs_a_marker() {
    let dir = project(&[("index.php", "<?php")]);
    assert!(detect(dir.path()).is_empty());
    let dir = project(&[("phpunit.xml", "<phpunit/>")]);
    assert_eq!(cmdline(find(&detect(dir.path()), "phpunit")), "phpunit");
    let dir = project(&[("composer.json", "{}")]);
    assert!(detect(dir.path()).is_empty());
}

#[test]
fn ruby_projects_list_rake_tasks_rspec_and_rails() {
    let rakefile = "\
require 'rake/testtask'

desc \"Build it\"
task :build do
  sh 'make'
end
task \"lint\" => [:build]
task deploy: :build do |t|
  puts t
end
namespace :db do
  desc 'Migrate'
  task :migrate, [:version] do |t, args|
    puts args
  end
  namespace :schema do
    task :load
  end
end
Rake::TestTask.new do |t|
  t.libs << 'test'
end
task default: :build
";
    let dir = project(&[
        ("Gemfile", "source 'https://rubygems.org'\ngem 'rspec'\n"),
        ("Rakefile", rakefile),
        ("bin/rails", "#!/usr/bin/env ruby\n"),
        ("spec/a_spec.rb", ""),
    ]);
    let c = detect(dir.path());
    assert_eq!(
        ids(&c),
        [
            "rails:server",
            "rake:build",
            "rake:lint",
            "rake:deploy",
            "rake:db:migrate",
            "rake:db:schema:load",
            "rake:test",
            "rake:default",
            "rspec"
        ]
    );
    assert_eq!(cmdline(find(&c, "rails:server")), "ruby bin/rails server");
    assert_eq!(cmdline(find(&c, "rake:db:migrate")), "bundle exec rake db:migrate");
    assert_eq!(find(&c, "rake:db:migrate").kind, "rake");
    assert!(find(&c, "rake:test").is_test);
    assert_eq!(cmdline(find(&c, "rspec")), "bundle exec rspec");
    assert!(find(&c, "rspec").is_test);
    assert_eq!(find(&c, "rake:build").extras.folder.as_deref(), Some("Rake"));
    assert!(c.iter().all(|c| c.debug_adapter.as_deref() == Some("rdbg")));
}

#[test]
fn ruby_minitest_projects_get_a_test_runner() {
    let dir = project(&[("Gemfile", "source 'https://rubygems.org'\n"), ("lib/a.rb", ""), ("test/a_test.rb", "")]);
    let c = detect(dir.path());
    let m = find(&c, "minitest");
    assert!(m.is_test);
    assert_eq!(m.kind, "ruby");
    assert_eq!(
        (m.command.as_str(), &m.args[..4]),
        ("bundle", &["exec", "ruby", "-Ilib", "-Itest"].map(String::from)[..])
    );
    assert_eq!(m.args.last().map(String::as_str), Some("test"));
    assert_eq!(m.debug_adapter.as_deref(), Some("rdbg"));
    // A `test` Rake task or RSpec already runs the tests.
    let dir = project(&[("Rakefile", "task :test\n"), ("test/a_test.rb", "")]);
    assert!(!ids(&detect(dir.path())).contains(&"minitest"));
    let dir = project(&[("Gemfile", "gem 'rspec'\n"), ("test/a_test.rb", "")]);
    assert!(!ids(&detect(dir.path())).contains(&"minitest"));
}

#[test]
fn ruby_without_bundler_runs_bare_tools() {
    let dir = project(&[("Rakefile", "task :test\n")]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["rake:test"]);
    assert_eq!(cmdline(&c[0]), "rake test");
    assert!(detect(project(&[("a.rb", "puts 1\n")]).path()).is_empty());
}

#[test]
fn all_builtin_families_find_independent_nested_projects_and_keep_owners() {
    let cases = [
        ("package.json", r#"{"scripts":{"test":"vitest"}}"#, "npm"),
        ("deno.json", r#"{"tasks":{"test":"deno test"}}"#, "deno"),
        ("Cargo.toml", "[package]\nname='demo'\nversion='0.1.0'\n[workspace]", "cargo"),
        ("go.mod", "module demo", "go"),
        ("pom.xml", "<project/>", "maven"),
        ("build.gradle.kts", "plugins { application }", "gradle"),
        ("pyproject.toml", "[tool.pytest.ini_options]", "pytest"),
        ("phpunit.xml", "<phpunit/>", "phpunit"),
        ("Rakefile.rb", "task :test do\nend", "rake"),
        ("CMakeLists.txt", "project(demo)", "cmake"),
        ("Makefile", "test:\n\techo ok", "make"),
        ("justfile", "test:\n    echo ok", "just"),
        ("project.godot", "[application]\nrun/main_scene=\"res://main.tscn\"", "godot"),
        ("gleam.toml", "name = \"demo\"", "gleam"),
    ];
    for (marker, text, kind) in cases {
        let dir = project(&[
            ("package.json", r#"{"scripts":{"build":"echo root"}}"#),
            (&format!("packages/apps/demo/{marker}"), text),
        ]);
        let configs = detect(dir.path());
        let found: Vec<_> = configs
            .iter()
            .filter(|c| c.kind == kind && c.cwd.as_deref() == Some(Path::new("packages/apps/demo")))
            .collect();
        assert!(!found.is_empty(), "{kind}: {configs:?}");
        for c in found {
            // JVM and Go configs already identify ownership through cwd / their typed model.
            if !matches!(kind, "gradle" | "maven" | "go" | "godot") {
                assert_eq!(c.extras.module.as_deref(), Some("packages/apps/demo"));
            }
        }
    }
}

#[test]
fn cmake_subdirectories_are_not_independent_builds() {
    let dir = project(&[
        ("CMakeLists.txt", "project(demo)\nadd_subdirectory(lib)"),
        ("lib/CMakeLists.txt", "add_library(lib lib.cpp)"),
    ]);
    assert!(detect(dir.path()).iter().filter(|c| c.kind == "cmake").all(|c| c.cwd.is_none()));
}

#[cfg(unix)]
#[test]
fn a_django_project_in_src_uses_the_environment_next_to_it() {
    let dir = project(&[("pyproject.toml", ""), (".venv/bin/python", ""), ("src/manage.py", "")]);
    let c = detect(dir.path());
    let python = dir.path().join(".venv/bin/python").to_string_lossy().into_owned();
    let server = find(&c, "django:runserver:src");
    assert_eq!(cmdline(server), format!("{python} manage.py runserver"));
    assert_eq!(server.cwd.as_ref().map(|p| p.to_string_lossy().into_owned()).as_deref(), Some("src"));
    assert_eq!(cmdline(find(&c, "django:test:src")), format!("{python} manage.py test"));

    let dir = project(&[("pyproject.toml", ""), ("uv.lock", ""), ("src/manage.py", "")]);
    assert_eq!(cmdline(find(&detect(dir.path()), "django:runserver:src")), "uv run python manage.py runserver");

    // Its own environment wins, and nothing above the opened project is used.
    let dir = project(&[(".venv/bin/python", ""), ("app/manage.py", ""), ("app/poetry.lock", "")]);
    assert_eq!(cmdline(find(&detect(dir.path()), "django:runserver:app")), "poetry run python manage.py runserver");
    let dir = project(&[(".venv/bin/python", ""), ("app/manage.py", "")]);
    let c = detect(&dir.path().join("app"));
    assert_eq!(cmdline(find(&c, "django:runserver")), "python3 manage.py runserver");

    // A folder borrowing the root's environment isn't a pytest project because pytest is installed there.
    let dir = project(&[
        ("pyproject.toml", ""),
        (".venv/bin/python", ""),
        (".venv/bin/pytest", ""),
        ("docs/requirements.txt", ""),
    ]);
    let c = detect(dir.path());
    assert!(c.iter().any(|c| c.id == "pytest"));
    assert!(!c.iter().any(|c| c.id.starts_with("pytest:")), "{:?}", c.iter().map(|c| &c.id).collect::<Vec<_>>());
}

#[test]
fn rebar3_projects() {
    let dir = project(&[("rebar.config", "{erl_opts, [debug_info]}.\n"), ("src/app.erl", "-module(app).\n")]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["rebar3:shell", "rebar3:eunit"]);
    assert_eq!(cmdline(&c[0]), "rebar3 shell");
    assert!(c[1].is_test);

    // Common Test suites in an umbrella app; the project's own rebar3 script.
    let dir = project(&[
        ("rebar.config", ""),
        ("rebar3", "#!/usr/bin/env escript\n"),
        ("apps/core/test/core_SUITE.erl", "-module(core_SUITE).\n"),
    ]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["rebar3:shell", "rebar3:eunit", "rebar3:ct"]);
    if !cfg!(windows) {
        assert_eq!(cmdline(find(&c, "rebar3:ct")), "./rebar3 ct");
    }
}

#[test]
fn mix_projects() {
    let dir = project(&[("mix.exs", "defmodule App.MixProject do\n  defp deps, do: []\nend\n")]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["mix:iex", "mix:test"]);
    assert_eq!(cmdline(&c[0]), "iex -S mix");
    assert!(c[1].is_test);

    let dir = project(&[("mix.exs", "defp deps do\n  [{:phoenix, \"~> 1.7\"}]\nend\n")]);
    assert_eq!(cmdline(&detect(dir.path())[0]), "iex -S mix phx.server");
}

#[test]
fn gleam_projects_run_the_main_module_and_the_tests() {
    let main = "import gleam/io\n\npub fn main() {\n  io.println(\"hi\")\n}\n";
    let dir = project(&[("gleam.toml", "name = \"app\"\nversion = \"1.0.0\"\n"), ("src/app.gleam", main)]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["gleam:run", "gleam:test"]);
    assert_eq!((c[0].name.as_str(), c[0].kind.as_str(), cmdline(&c[0]).as_str()), ("gleam run", "gleam", "gleam run"));
    assert_eq!(c[0].extras.params.get("source").map(String::as_str), Some("src/app.gleam"));
    assert!(!c[0].is_test);
    assert_eq!((c[1].name.as_str(), cmdline(&c[1]).as_str()), ("gleam test", "gleam test"));
    assert!(c[1].is_test);

    let library = "pub fn add(a: Int, b: Int) -> Int {\n  a + b\n}\n";
    let commented = "// pub fn main() {\n//   todo\n// }\n";
    for files in [
        &[("gleam.toml", "name = \"app\"\n"), ("src/app.gleam", library)][..],
        &[("gleam.toml", "name = \"app\"\n"), ("src/app.gleam", commented)],
        &[("gleam.toml", "name = \"app\"\n"), ("src/app.gleam", library), ("src/other.gleam", main)],
        &[("gleam.toml", "version = \"1.0.0\"\n"), ("src/app.gleam", main)],
        &[("gleam.toml", "name = \"app\n"), ("src/app.gleam", main)],
    ] {
        assert_eq!(ids(&detect(project(files).path())), ["gleam:test"], "{files:?}");
    }
}

#[test]
fn nested_gleam_projects_are_named_by_folder() {
    let dir = project(&[
        ("mise.toml", "[tools]\nerlang = \"27.3.2\"\n"),
        ("lasagna/gleam.toml", "name = \"lasagna\"\n"),
        ("lasagna/src/lasagna.gleam", "pub fn alarm() -> String {\n  \"Ding!\"\n}\n"),
        ("lasagna/build/packages/gleeunit/gleam.toml", "name = \"gleeunit\"\n"),
        ("accumulate/gleam.toml", "name = \"accumulate\"\n"),
        ("rna-transcription/gleam.toml", "name = \"rna_transcription\"\n"),
        ("rna-transcription/src/rna_transcription.gleam", "pub fn main() {\n  Nil\n}\n"),
    ]);
    let c = detect(dir.path());
    let names: Vec<_> = c.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "accumulate: gleam test",
            "lasagna: gleam test",
            "rna-transcription: gleam run",
            "rna-transcription: gleam test"
        ]
    );
    assert_eq!(find(&c, "gleam:test:lasagna").cwd.as_deref(), Some(Path::new("lasagna")));
    assert_eq!(find(&c, "gleam:test:accumulate").cwd.as_deref(), Some(Path::new("accumulate")));
    let run = find(&c, "gleam:run:rna-transcription");
    assert_eq!(run.cwd.as_deref(), Some(Path::new("rna-transcription")));
    assert_eq!(run.extras.params.get("source").map(String::as_str), Some("src/rna_transcription.gleam"));
}

#[test]
fn sbt_projects() {
    let dir = project(&[
        ("build.sbt", "lazy val core = project\n"),
        ("core/build.sbt", "libraryDependencies += \"a\" % \"b\" % \"1\"\n"),
        ("core/src/main/scala/App.scala", "object App\n"),
    ]);
    let c = detect(dir.path());
    assert_eq!(ids(&c), ["sbt:run", "sbt:test"]);
    assert_eq!(cmdline(&c[0]), "sbt run");
    assert!(c[1].is_test && c.iter().all(|c| c.kind == "sbt"));

    let dir = project(&[("build.sbt", ""), ("sbt", "#!/bin/sh\n")]);
    if !cfg!(windows) {
        assert_eq!(cmdline(&detect(dir.path())[1]), "./sbt test");
    }
}

/// UE writes a `.sln` listing the engine's own tool projects; expanding it buries the run menu.
#[test]
fn a_solution_in_a_unreal_project_is_not_expanded_into_dotnet_configurations() {
    let dir = project(&[
        ("Game.uproject", r#"{"FileVersion":3,"EngineAssociation":"5.8"}"#),
        (
            "Game.sln",
            r#"Microsoft Visual Studio Solution File, Format Version 12.00
Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "Game", "Source\Game\Game.csproj", "{00000000-0000-0000-0000-000000000000}"
EndProject
"#,
        ),
        (
            "Source/Game/Game.csproj",
            r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>"#,
        ),
    ]);
    let c = detect(dir.path());
    assert!(c.iter().all(|c| !c.kind.starts_with("dotnet")), "{:?}", ids(&c));
}

/// The engine keeps copies of its tool projects under the generated trees, which hold no code
/// anyone runs from here — and on a real project they are deep enough to slow detection down.
#[test]
fn csproj_under_unreal_generated_directories_is_not_detected() {
    let exe =
        r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>"#;
    let dir = project(&[
        ("Intermediate/ProjectFiles/UnrealBuildTool/UnrealBuildTool.csproj", exe),
        ("Binaries/Win64/ShaderCopy/ShaderCopy.csproj", exe),
        ("Saved/Tools/Helper/Helper.csproj", exe),
        ("DerivedDataCache/Worker/Worker.csproj", exe),
    ]);
    let c = detect(dir.path());
    assert!(c.is_empty(), "{:?}", ids(&c));
}

#[test]
fn nested_cmake_projects_use_their_own_presets() {
    use ide_core::settings::{CMakeProfile, CMakeSettings};
    let presets = r#"{"version": 3, "configurePresets": [{"name": "dev", "binaryDir": "out/dev"}]}"#;
    let dir = project(&[
        ("one/CMakeLists.txt", "project(one)"),
        ("one/CMakePresets.json", presets),
        ("two/CMakeLists.txt", "project(two)"),
    ]);
    let preset_configures = |configs: &[RunConfig]| -> Vec<String> {
        let mut ids: Vec<_> =
            configs.iter().filter(|c| c.args.first().is_some_and(|a| a == "--preset")).map(|c| c.id.clone()).collect();
        ids.sort();
        ids
    };
    // The settings' explicit profiles describe the root project only, never nested ones.
    let settings = CMakeSettings {
        profiles: Some(vec![CMakeProfile::default()]),
        enabled_presets: vec!["dev".into()],
        ..Default::default()
    };
    let configs = ide_run::detect_with_cmake(dir.path(), &[], &settings, &[]);
    let ids = preset_configures(&configs);
    assert_eq!(ids.len(), 1, "{ids:?}");
    assert!(ids[0].contains("cmake:profile:configure") && ids[0].contains("one"), "{ids:?}");
    // Without presets, the nested project without any keeps the automatic discovery.
    assert!(configs.iter().any(|c| c.id.contains("two") && c.args.first().is_some_and(|a| a == "-S")));
    // Presets are disabled until enabled (as in CLion), and can all be ignored.
    for settings in [
        CMakeSettings { ignore_presets: true, enabled_presets: vec!["dev".into()], ..Default::default() },
        CMakeSettings::default(),
    ] {
        assert!(preset_configures(&ide_run::detect_with_cmake(dir.path(), &[], &settings, &[])).is_empty());
    }
}

#[test]
fn saved_configurations_of_the_active_profile_keep_their_ids_from_before_the_switcher() {
    use ide_core::settings::{CMakeProfile, CMakeSettings};
    let dir = project(&[("CMakeLists.txt", "project(app)\n")]);
    let profile = |name: &str| CMakeProfile { name: name.into(), build_type: name.into(), ..Default::default() };
    let settings = CMakeSettings {
        profiles: Some(vec![profile("Debug"), profile("Release")]),
        active_profile: "Release".into(),
        ..Default::default()
    };
    cmake_reply(dir.path(), "cmake-build-release", &[("Release", &["app"])]);
    fs::remove_file(dir.path().join("cmake-build-release/CMakeCache.txt")).unwrap();
    let detected = ide_run::detect_with_cmake(dir.path(), &[], &settings, &[]);
    // Saved when every profile was detected: Release, the second profile, had `cmake:profile:1:`.
    let mut build = find(&detected, "cmake:profile:build").clone();
    build.id = "cmake:profile:1:build".into();
    build.args.push("-j3".into());
    build.extras.before_launch[0].target = "cmake:profile:1:configure".into();
    let mut other = build.clone();
    other.id = "cmake:profile:0:build".into();
    let mut app = find(&detected, "cmake:profile:target:app").clone();
    app.id = "cmake:profile:1::app".into();
    app.extras.before_launch[0].target = "cmake:profile:1:Release:app:build".into();
    let mut saved = vec![build, other, app];
    let mut removed =
        ["cmake:profile:1:test", "cmake:profile:0:test", "cmake:profile:1:Release:app:build"].map(String::from);
    ide_run::upgrade_cmake_profile_ids(dir.path(), &settings, &mut saved, &mut removed);
    assert_eq!(ids(&saved), ["cmake:profile:build", "cmake:profile:0:build", "cmake:profile:target:app"]);
    assert_eq!(saved[0].extras.before_launch[0].target, "cmake:profile:configure");
    assert_eq!(saved[2].extras.before_launch[0].target, "cmake:profile:target:app:build");
    assert_eq!(removed, ["cmake:profile:test", "cmake:profile:0:test", "cmake:profile:target:app:build"]);
    // The ids are the ones detection gives, so the customization replaces the detected one.
    assert!(detected.iter().any(|c| c.id == saved[0].id));
    assert!(detected.iter().any(|c| c.id == saved[2].id));
    assert!(detected.iter().any(|c| c.id == removed[2]));
    // Without saved profiles (automatic discovery or presets only) there were no such ids.
    let presets = CMakeSettings { profiles: None, ..settings };
    let mut untouched = vec!["cmake:profile:0:test".to_owned()];
    ide_run::upgrade_cmake_profile_ids(dir.path(), &presets, &mut [], &mut untouched);
    assert_eq!(untouched, ["cmake:profile:0:test"]);
}

#[test]
fn cmake_installs_the_build_directory_after_building_it() {
    let dir = project(&[
        ("CMakeLists.txt", "project(demo)\ninstall(FILES a.txt DESTINATION share)"),
        ("build/CMakeCache.txt", ""),
    ]);
    let configs = detect(dir.path());
    let install = configs.iter().find(|c| c.name == "CMake Install").expect("CMake Install configuration");
    assert_eq!(install.command, "cmake");
    assert_eq!(install.args, ["--install", "build", "--config", "Debug"]);
    let build = configs.iter().find(|c| c.name == "CMake Build").unwrap();
    assert!(install.extras.before_launch.iter().any(|b| b.kind == "build" && b.target == build.id));
}
