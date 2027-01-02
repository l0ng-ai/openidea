//! Creates real projects with each generator and builds them, with the toolchains
//! installed on this machine (`--ignored`; most generators need the network).
//! `cargo test -p ide-scaffold --test scaffold_smoke -- --ignored --exact <generator>`
//! runs one; an upstream CLI changing its options shows up here first.

use ide_core::CancellationToken;
use ide_scaffold::{CreateRequest, ScaffoldEvent, create};
use std::path::{Path, PathBuf};
use std::process::Command;

fn smoke(generator: &str, values: &[(&str, &str)], build: &[&str]) {
    let (_tmp, dir) = create_project(generator, true, values);
    assert!(dir.join(".git").is_dir(), "{generator}: no repository");
    assert_environment_in_place(&dir);
    if build.is_empty() {
        return;
    }
    run(&dir, build);
}

/// A virtual environment points at the project, not at the folder it was created in.
fn assert_environment_in_place(dir: &Path) {
    let mut folders = vec![dir.join(".venv")];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_symlink() {
                continue;
            } else if path.is_dir() {
                folders.push(path);
            } else if let Ok(text) = std::fs::read_to_string(&path) {
                assert!(!text.contains(".openidea-new-"), "{} names the staging folder", path.display());
            }
        }
    }
}

/// Creates `smoke-app` in a temporary folder that lasts as long as the returned guard.
fn create_project(generator: &str, git: bool, values: &[(&str, &str)]) -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let req = CreateRequest {
        generator: generator.into(),
        location: tmp.path().to_path_buf().into(),
        name: "smoke-app".into(),
        git,
        values: values.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
    };
    let dir = create(&req, None, &CancellationToken::new(), &|e| match e {
        ScaffoldEvent::Step { text } => eprintln!("== {text}"),
        ScaffoldEvent::Line { text } => eprintln!("   {text}"),
    })
    .unwrap_or_else(|e| panic!("{generator}: {}", e.message));
    (tmp, dir)
}

fn run(dir: &Path, argv: &[&str]) {
    let program = ide_core::process::find_executable(argv[0], &std::env::var_os("PATH").unwrap_or_default())
        .unwrap_or_else(|| dir.join(argv[0]));
    let status = Command::new(program).args(&argv[1..]).current_dir(dir).status().unwrap();
    assert!(status.success(), "`{}` failed in {}", argv.join(" "), dir.display());
}

macro_rules! smoke {
    ($($name:ident: $generator:literal, [$(($k:literal, $v:literal)),* $(,)?], [$($arg:literal),* $(,)?];)*) => {
        $(
            #[test]
            #[ignore]
            fn $name() {
                smoke($generator, &[$(($k, $v)),*], &[$($arg),*]);
            }
        )*
    };
}

smoke! {
    empty: "empty", [], [];
    java: "java", [], ["mvn", "-q", "compile"];
    java_gradle: "java", [("build", "gradle")], ["./gradlew", "-q", "compileJava"];
    kotlin: "kotlin", [], ["./gradlew", "-q", "compileKotlin"];
    kotlin_maven: "kotlin", [("build", "maven")], ["mvn", "-q", "compile"];
    android: "android", [], ["./gradlew", "-q", "assembleDebug"];
    ktor: "ktor", [], ["./gradlew", "-q", "compileKotlin"];
    spring_boot: "spring-boot", [("type", "maven-project"), ("language", "java"), ("dependencies", "web")], ["./mvnw", "-q", "compile"];
    maven_archetype: "maven-archetype", [("archetype", "org.apache.maven.archetypes:maven-archetype-quickstart:1.5")], ["mvn", "-q", "compile"];
    quarkus: "quarkus", [("dependencies", "io.quarkus:quarkus-rest")], ["./mvnw", "-q", "compile"];
    micronaut: "micronaut", [("type", "DEFAULT"), ("lang", "JAVA"), ("build", "GRADLE"), ("test", "JUNIT")], ["./gradlew", "-q", "compileJava"];
    scala: "scala", [], ["sbt", "compile"];
    python: "python", [], ["uv", "run", "python", "-c", "pass"];
    django: "django", [], ["uv", "run", "python", "manage.py", "check"];
    fastapi: "fastapi", [], ["uv", "run", "python", "-c", "import main"];
    flask: "flask", [], ["uv", "run", "python", "-c", "import app"];
    node: "node", [], ["node", "src/index.ts"];
    vite: "vite", [], ["npm", "run", "build"];
    nextjs: "nextjs", [], ["npm", "run", "build"];
    nuxt: "nuxt", [], ["npm", "run", "build"];
    angular: "angular", [], ["npm", "run", "build"];
    sveltekit: "sveltekit", [], ["npm", "run", "build"];
    astro: "astro", [], ["npm", "run", "build"];
    nestjs: "nestjs", [], ["npm", "run", "build"];
    express: "express", [], ["node", "--check", "index.js"];
    fastify: "fastify", [], ["npm", "test"];
    hono: "hono", [], ["npm", "run", "build"];
    elysia: "elysia", [], ["bun", "build", "src/index.ts", "--target", "bun", "--outdir", "dist"];
    vue: "vue", [("router", "true"), ("pinia", "true"), ("vitest", "true"), ("eslint", "true")], ["npm", "run", "build"];
    expo: "expo", [], ["npx", "tsc", "--noEmit"];
    electron: "electron", [], ["npx", "tsc", "--noEmit"];
    electron_pnpm: "electron", [("pm", "pnpm")], ["pnpm", "exec", "tsc", "--noEmit"];
    html: "html", [], [];
    go: "go", [], ["go", "build", "./..."];
    rust: "rust", [], ["cargo", "build", "-q"];
    cpp: "cpp", [], ["cmake", "-S", ".", "-B", "build"];
    cpp_c: "cpp", [("lang", "c")], ["cmake", "-S", ".", "-B", "build"];
    cpp_static_library: "cpp", [("kind", "library")], ["cmake", "-S", ".", "-B", "build"];
    cpp_c_shared_library: "cpp", [("lang", "c"), ("kind", "library"), ("libtype", "shared")], ["cmake", "-S", ".", "-B", "build"];
    zig: "zig", [], ["zig", "build"];
    odin: "odin", [], ["odin", "build", ".", "-o:minimal"];
    dotnet: "dotnet", [], ["dotnet", "build"];
    php: "php", [], ["php", "public/index.php"];
    laravel: "laravel", [], ["php", "artisan", "--version"];
    symfony: "symfony", [], ["php", "bin/console", "about"];
    codeigniter: "codeigniter", [], ["php", "spark", "--version"];
    cakephp: "cakephp", [], ["bin/cake", "--version"];
    ruby: "ruby", [], ["ruby", "main.rb"];
    rails: "rails", [], ["bin/rails", "about"];
    dart: "dart", [], ["dart", "analyze"];
    flutter: "flutter", [], ["flutter", "analyze"];
    swift: "swift", [], ["swift", "build"];
    apple_app_ios: "apple-app", [("platform", "ios")], ["xcodebuild", "-scheme", "smoke-app", "-destination", "generic/platform=iOS Simulator", "build"];
    apple_app_macos: "apple-app", [("platform", "macos")], ["xcodebuild", "-scheme", "smoke-app", "-destination", "platform=macOS", "build"];
    apple_framework: "apple-framework", [("platform", "ios")], ["xcodebuild", "-scheme", "smoke-app", "-destination", "generic/platform=iOS Simulator", "build"];
    elixir: "elixir", [], ["mix", "compile"];
    phoenix: "phoenix", [("database", "none")], [];
    gleam: "gleam", [], ["gleam", "test"];
    haskell: "haskell", [], ["cabal", "build"];
    openidea_plugin_theme: "openidea-plugin", [("template", "theme")], ["openidea-plugin", "check", "."];
    openidea_plugin_language: "openidea-plugin", [("template", "language"), ("id", "acme.smoke")], ["openidea-plugin", "check", "."];
}

/// The service must offer YAML in its metadata as well as accept it when creating the project.
#[test]
#[ignore]
fn spring_boot_yaml() {
    let fields = ide_scaffold::options("spring-boot", &Default::default(), &CancellationToken::new()).unwrap();
    let format = fields.iter().find(|f| f.id == "configurationFileFormat").expect("configuration format");
    let ide_scaffold::FieldKind::Choice { options, .. } = &format.kind else { panic!() };
    assert!(options.iter().any(|option| option.value == "yaml"));
    let (_tmp, dir) = create_project("spring-boot", false, &[("configurationFileFormat", "yaml")]);
    assert!(dir.join("src/main/resources/application.yaml").is_file());
}

/// Add New Project of a solution: the project alone, without a solution or `.gitignore` of its own.
#[test]
#[ignore]
fn dotnet_for_an_existing_solution() {
    let (_tmp, dir) = create_project("dotnet", false, &[("template", "classlib"), ("solution", "existing")]);
    let mut names: Vec<String> =
        std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.retain(|n| n != "obj");
    names.sort();
    assert_eq!(names, ["Class1.cs", "smoke-app.csproj"]);
}

/// A JavaScript project without Git keeps the edited package name and Gleam's starter files.
#[test]
#[ignore]
fn gleam_javascript() {
    let (_tmp, dir) = create_project("gleam", false, &[("target", "javascript"), ("package", "web_demo")]);
    assert_eq!(dir.file_name().unwrap(), "smoke-app");
    let manifest = std::fs::read_to_string(dir.join("gleam.toml")).unwrap();
    assert!(manifest.contains("name = \"web_demo\""), "{manifest}");
    assert!(manifest.contains("target = \"javascript\""), "{manifest}");
    assert!(dir.join(".gitignore").is_file(), "no .gitignore");
    let workflows = std::fs::read_dir(dir.join(".github/workflows")).map(|d| d.count()).unwrap_or(0);
    assert!(workflows > 0, "no GitHub Actions workflow");
    assert!(!dir.join(".git").exists(), "a repository was created");
    run(&dir, &["gleam", "test"]);
}

/// Every generator has a smoke test.
#[test]
fn every_generator_has_a_smoke_test() {
    let source = include_str!("scaffold_smoke.rs");
    for g in ide_scaffold::catalog() {
        assert!(source.contains(&format!(": \"{}\", [", g.id)), "no smoke test for `{}`", g.id);
    }
}
