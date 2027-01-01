use crate::Host;
use ide_command::command;
use ide_core::{IdeError, IdeResult};
use ide_run::RunConfig;
use ide_run::import::{RunImport, RunImportSource};
use std::sync::Arc;

#[command(trust = trusted)]
pub async fn run_dotnet_resolve(host: &Host, window: &str, config: RunConfig, debug: bool) -> IdeResult<RunConfig> {
    host.require_trust(window)?;
    if !matches!(config.kind.as_str(), "dotnet" | "dotnet-test")
        || config.extras.target.as_ref().is_some_and(|s| !s.is_empty())
    {
        return Err(IdeError::invalid(".NET Project requires the local machine"));
    }
    let project = host.project(window)?;
    let mut config = host.blocking(move || ide_run::dotnet::resolve(&project.root, config)).await?;
    if debug {
        let root = host.project(window)?.root.clone();
        let target = ide_run::dotnet::target_path(&root, &config).await?;
        config.extras.params.insert("targetPath".into(), target);
    }
    Ok(config)
}

/// Lists a .NET test project's tests without running them (Unit Tests tool window): its last
/// listing while its assembly is unchanged, the rebuilt assembly's tests after a build, and with
/// `refresh` (or nothing listed yet) the tests of a fresh build.
#[command(trust = trusted)]
pub async fn run_dotnet_discover_tests(
    host: &Host,
    window: &str,
    project: String,
    framework: String,
    refresh: bool,
    request: ide_core::RequestId,
) -> IdeResult<ide_run::dotnet_tests::DotnetTestDiscovery> {
    host.require_trust(window)?;
    let opened = host.project(window)?;
    let path = opened.root.join(project);
    let cache = opened.cache_dir.join("dotnet-tests.json");
    let cancel = host.begin_project_request(window, request);
    let result =
        host.blocking(move || ide_run::dotnet_tests::discover(&path, &framework, &cache, refresh, &cancel)).await;
    host.end_request(request);
    result
}

/// The tests of an `xcodebuild test` result bundle, as `xcresulttool` reports them (JSON).
#[command(trust = trusted)]
pub async fn run_xcode_test_results(host: &Host, window: &str, bundle: std::path::PathBuf) -> IdeResult<String> {
    host.require_trust(window)?;
    if bundle.extension().is_none_or(|e| e != "xcresult") {
        return Err(IdeError::invalid("Not an Xcode result bundle"));
    }
    let mut cmd = tokio::process::Command::new("xcrun");
    // The project's Xcode reads the bundle its `xcodebuild` wrote.
    cmd.current_dir(&host.project(window)?.root);
    cmd.args(["xcresulttool", "get", "test-results", "tests", "--compact", "--path"]).arg(&bundle);
    ide_core::process::prepare(cmd.as_std_mut());
    let out = cmd.output().await?;
    if !out.status.success() {
        return Err(IdeError::internal(String::from_utf8_lossy(&out.stderr).trim().to_owned()));
    }
    String::from_utf8(out.stdout).map_err(|e| IdeError::internal(e.to_string()))
}

fn application_cache(project: &crate::project::Project, id: &str) -> std::path::PathBuf {
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    id.hash(&mut hash);
    project.cache_dir.join("application-update").join(format!("{:x}", hash.finish()))
}

#[command(trust = trusted)]
pub async fn run_application_build(
    host: &Host,
    window: &str,
    config: RunConfig,
    module: std::path::PathBuf,
) -> IdeResult<RunConfig> {
    host.require_trust(window)?;
    if config.kind != "spring-boot" || config.extras.target.as_ref().is_some_and(|t| !t.is_empty()) {
        return Err(IdeError::invalid("Application resource updates require a local Spring Boot configuration"));
    }
    let project = host.project(window)?;
    tokio::task::spawn_blocking(move || {
        use crate::ops::build::{load, with_maven_sync_options, workspace};
        let pom = config
            .extras
            .params
            .get("mavenPom")
            .filter(|pom| !pom.is_empty())
            .map(|pom| ide_core::project_roots::resolve(&project.root, std::path::Path::new(pom)));
        let (root, model) = if let Some(pom) = pom {
            let scope = workspace::scope_for_linked_pom(&project, &pom)?;
            let mut model = with_maven_sync_options(load(&scope), &scope.cache);
            model.select_maven_launch_pom(&scope.root, &pom)?;
            (scope.root, model)
        } else {
            let scope = workspace::window_scope(&project);
            let model = with_maven_sync_options(load(&scope), &scope.cache);
            (scope.root, model)
        };
        let module = ide_core::project_roots::resolve(&project.root, &module);
        let plan =
            ide_build::application_update::plan(&root, &model, &module, &application_cache(&project, &config.id))?;
        let mut env = plan.env;
        env.extend(config.env);
        Ok(RunConfig {
            id: format!("application-build:{}", config.id),
            name: format!("Update {}", config.name),
            kind: plan.kind.into(),
            command: plan.command,
            args: plan.args,
            cwd: Some(root.join(plan.cwd).into()),
            env,
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: ide_run::RunExtras {
                include_system_env: config.extras.include_system_env,
                env_files: config.extras.env_files,
                ..Default::default()
            },
        })
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

#[command(trust = trusted)]
pub async fn run_application_publish(
    host: &Host,
    window: &str,
    config: RunConfig,
    class_paths: Vec<String>,
    main_class: String,
) -> IdeResult<()> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    tokio::task::spawn_blocking(move || {
        ide_build::application_update::publish(
            &project.root,
            &application_cache(&project, &config.id),
            &class_paths,
            &main_class,
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Configuration templates: per-type defaults applied to new configurations.
#[command(trust = trusted)]
pub async fn run_templates(host: &Host, window: &str) -> IdeResult<Vec<RunConfig>> {
    let root = host.project(window)?.root.clone();
    crate::ops::blocking(move || ide_run::load_templates(&root)).await
}

#[command(trust = trusted)]
pub async fn run_save_templates(host: &Host, window: &str, templates: Vec<RunConfig>) -> IdeResult<()> {
    let root = host.project(window)?.root.clone();
    crate::ops::blocking(move || ide_run::save_templates(&root, &templates)).await
}

/// Project files run configurations can be imported from (`.vscode/launch.json`).
#[command(trust = trusted)]
pub async fn run_import_sources(host: &Host, window: &str) -> IdeResult<Vec<RunImportSource>> {
    let root = host.project(window)?.root.clone();
    crate::ops::blocking(move || Ok(ide_run::import::available(&root))).await
}

/// Configurations read from `source`, not saved; names already in `existing` are skipped.
#[command(trust = trusted)]
pub async fn run_import_configs(
    host: &Host,
    window: &str,
    source: RunImportSource,
    existing: Vec<RunConfig>,
) -> IdeResult<RunImport> {
    // `existing`: the configurations being edited.
    host.require_trust(window)?;
    let root = host.project(window)?.root.clone();
    crate::ops::blocking(move || ide_run::import_configs(&root, source, &existing)).await
}

/// The environment runs inherit when "Include system environment variables" is on.
#[command(trust = always)]
pub fn run_system_env() -> std::collections::BTreeMap<String, String> {
    ide_run::system_env()
}

/// Variables of the `.env` files a debug launch names, for the debugger to start with.
#[command(trust = trusted)]
pub async fn run_env_files(files: Vec<std::path::PathBuf>) -> IdeResult<std::collections::BTreeMap<String, String>> {
    // In order (later files win): the same files a run loads, over the system environment
    // debug adapters inherit.
    crate::ops::blocking(move || {
        ide_run::envfile::load(&files, &ide_run::system_env())
            .map_err(|e| IdeError::not_found(format!("cannot read .env file: {e}")))
    })
    .await
}

/// Writes the Gradle init script adding `jvm_args` to the JVMs the build forks; returns its path.
#[command(trust = always)]
pub async fn run_gradle_jvm_args_script(jvm_args: Vec<String>) -> IdeResult<String> {
    // The forked JVMs: `bootRun`, `run`, tests; the path is for `--init-script`.
    tokio::task::spawn_blocking(move || {
        ide_run::gradle_jvm::default_dir()
            .and_then(|dir| ide_run::gradle_jvm::write_init_script(&dir, &jvm_args))
            .map(|p| p.to_string_lossy().into_owned())
            .map_err(|e| IdeError::internal(format!("cannot write the Gradle init script: {e}")))
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Writes one of the IDE's Gradle init scripts where the build runs; returns its path.
#[command(trust = trusted)]
pub async fn run_gradle_init_script(name: String, text: String) -> IdeResult<String> {
    // `text`; the file is named `<name>-<hash>`, for `--init-script`.
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(IdeError::invalid(format!("invalid init script name {name:?}")));
    }
    tokio::task::spawn_blocking(move || {
        ide_run::gradle_jvm::default_dir()
            .and_then(|dir| ide_run::gradle_jvm::write_script(&dir, &name, &text))
            .map(|p| p.to_string_lossy().into_owned())
            .map_err(|e| IdeError::internal(format!("cannot write the Gradle init script: {e}")))
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Results from the JUnit XML reports (Surefire, Failsafe, Gradle) changed by `run`.
/// Without a run id, read reports in `module` written since `since_ms` (Unix epoch, ms).
#[command(trust = trusted)]
pub async fn run_test_reports(
    host: &Arc<Host>,
    window: &str,
    module: Option<std::path::PathBuf>,
    since_ms: f64,
    run: Option<ide_core::RunId>,
) -> IdeResult<Vec<ide_run::junit::TestCaseReport>> {
    let root = host.project(window)?.root.clone();
    let since = std::time::UNIX_EPOCH + std::time::Duration::from_millis(since_ms.max(0.0) as u64);
    if let Some(run) = run {
        let host = Arc::clone(host);
        return crate::ops::blocking_value(move || host.processes.test_reports(run, &root, since)).await;
    }
    let dir = module.map(|m| root.join(m)).unwrap_or(root);
    tokio::task::spawn_blocking(move || ide_run::junit::read_reports(&ide_run::junit::report_dirs(&dir), since))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))
}

#[command(trust = trusted)]
pub async fn run_tomcat_home(host: &Host, window: &str, home: String) -> IdeResult<ide_run::tomcat::TomcatHome> {
    host.require_trust(window)?;
    let root = host.project(window)?.root.clone();
    tokio::task::spawn_blocking(move || ide_run::tomcat::validate_home(&root.join(home)))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
}

#[command(trust = trusted)]
pub async fn run_tomcat_installations(
    host: &Host,
    window: &str,
) -> IdeResult<Vec<ide_run::tomcat::TomcatInstallation>> {
    host.require_trust(window)?;
    tokio::task::spawn_blocking(ide_run::tomcat::detect_installations)
        .await
        .map_err(|e| IdeError::internal(e.to_string()))
}

/// Id prefix of a Project Structure WAR artifact (a project without a build tool).
const PROJECT_ARTIFACT: &str = "project:";

fn project_web_artifacts(ps: &ide_core::settings::ProjectStructureSettings) -> Vec<ide_build::web::WebArtifact> {
    ide_build::compile::structure_web_artifacts(ps)
        .into_iter()
        .map(|a| ide_build::web::WebArtifact {
            id: format!("{PROJECT_ARTIFACT}{}", a.name),
            name: a.name.split(':').next().unwrap_or(&a.name).to_owned(),
            module: if a.module == "." { String::new() } else { a.module.clone() },
            tool: "project".into(),
        })
        .collect()
}

/// Compiles the project and builds the Project Structure artifact `name` for Tomcat to
/// deploy, recording its output path in `base` like a build tool's archive.
/// The artifact lives outside `base` (at `artifact_file`), so `tomcat::prepare` recreating
/// the runtime directory does not delete what was just built.
#[allow(clippy::too_many_arguments)]
fn build_project_war(
    root: &std::path::Path,
    settings: &ide_core::settings::Settings,
    detected: &[ide_workspace::roots::SourceFolder],
    name: &str,
    base: &std::path::Path,
    cache: &std::path::Path,
    service: &ide_build::jbuild::JavaBuildService,
    data_dir: &std::path::Path,
    sink: Option<&ide_core::SharedSink>,
    cancel: &ide_core::CancellationToken,
    on_event: &(dyn Fn(ide_build::compile::BuildEvent) + Sync),
) -> IdeResult<()> {
    use ide_build::compile;
    let (ps, roots, jdk) = crate::ops::build::structure_inputs(root, settings, detected);
    let artifact = ps
        .artifacts
        .iter()
        .find(|a| a.name == name)
        .ok_or_else(|| IdeError::invalid(format!("No artifact named {name} in Project Structure › Artifacts")))?;
    let target = compile::artifact_file(root, artifact);
    let result = if let (Some(jdk), Some(jar)) = (jdk.as_ref(), ide_sdk::java::java_build_jar(data_dir)) {
        let ctx = compile::StructureBuildContext {
            root,
            ps: &ps,
            roots: &roots,
            jdk,
            language_level: &settings.languages.java.language_level,
            javac_heap_mb: settings.build.javac_heap_mb,
            javac_vm_options: &ide_run::import::split_args(&settings.build.javac_vm_options),
            cache,
            jar: &jar,
            service,
        };
        match compile::structure_build_war(&ctx, artifact, None, cancel, on_event) {
            Ok(result) => result,
            Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled => return Err(e),
            Err(e) => {
                tracing::warn!("Incremental Project Structure build failed, falling back to javac: {}", e.message);
                let plan = compile::structure_war_plan(
                    root,
                    &ps,
                    &roots,
                    Some(jdk),
                    &settings.languages.java.language_level,
                    artifact,
                    None,
                    cache,
                )?;
                compile::run(root, &plan, cancel, on_event)?
            }
        }
    } else {
        let plan = compile::structure_war_plan(
            root,
            &ps,
            &roots,
            jdk.as_ref(),
            &settings.languages.java.language_level,
            artifact,
            None,
            cache,
        )?;
        compile::run(root, &plan, cancel, on_event)?
    };
    if let Some(sink) = sink {
        for (path, items) in compile::diagnostics(&result.messages) {
            sink.emit(ide_core::IdeEvent::Diagnostics {
                path: path.into(),
                source: compile::DIAGNOSTICS_SOURCE.into(),
                items,
            });
        }
    }
    if !result.success {
        let first = result.messages.iter().find(|m| m.severity == ide_core::Severity::Error);
        let text = match first {
            Some(m) => match (&m.path, m.range) {
                (Some(path), Some(range)) => {
                    format!("{}:{}: {}", std::path::PathBuf::from(path.clone()).display(), range.start.line + 1, m.text)
                }
                _ => m.text.clone(),
            },
            None => "the build failed".into(),
        };
        return Err(IdeError::invalid(format!("Cannot build {name}: {text}")));
    }
    std::fs::create_dir_all(base)?;
    std::fs::write(base.join("artifact-id.txt"), format!("{PROJECT_ARTIFACT}{name}"))?;
    std::fs::write(base.join("artifact-path.txt"), target.to_string_lossy().as_bytes())?;
    Ok(())
}

#[command(trust = trusted)]
pub async fn run_tomcat_artifacts(host: &Host, window: &str) -> IdeResult<Vec<ide_build::web::WebArtifact>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    tokio::task::spawn_blocking(move || {
        let settings = project.settings.effective();
        let model = crate::ops::build::load(&crate::ops::build::workspace::window_scope(&project));
        let mut artifacts = ide_build::web::artifacts(&project.root, &model);
        // Without a build tool, the Project Structure's WAR artifacts are built by the IDE.
        if model.maven.is_none() && model.gradle.is_empty() {
            let detected = project.detected_roots.read().clone();
            let (ps, _, _) = crate::ops::build::structure_inputs(&project.root, &settings, &detected);
            artifacts.extend(project_web_artifacts(&ps));
        }
        artifacts
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))
}

#[command(trust = trusted)]
pub async fn run_tomcat_build(
    host: &Host,
    window: &str,
    config: RunConfig,
    request: ide_core::RequestId,
    on_event: crate::ops::Channel<ide_build::compile::BuildEvent>,
    force_full: Option<bool>,
) -> IdeResult<Option<RunConfig>> {
    host.require_trust(window)?;
    if config.extras.params.get("deployment").is_some_and(|v| v != "artifact") {
        return Ok(None);
    }
    let token = host.begin_project_request(window, request);
    let result = run_tomcat_build_inner(host, window, config, force_full.unwrap_or(false), &token, on_event).await;
    host.end_request(request);
    result
}

async fn run_tomcat_build_inner(
    host: &Host,
    window: &str,
    config: RunConfig,
    force_full: bool,
    token: &ide_core::CancellationToken,
    on_event: crate::ops::Channel<ide_build::compile::BuildEvent>,
) -> IdeResult<Option<RunConfig>> {
    let project = host.project(window)?;
    let (service, data_dir) = (host.java_build.clone(), host.local_data_dir.clone());
    let token = token.clone();
    tokio::task::spawn_blocking(move || {
        let events = |event| {
            let _ = on_event.send(event);
        };
        let settings = project.settings.effective();
        let scope = crate::ops::build::workspace::window_scope(&project);
        let model = crate::ops::build::with_maven_sync_options(crate::ops::build::load(&scope), &scope.cache);
        let mut artifacts = ide_build::web::artifacts(&project.root, &model);
        if model.maven.is_none() && model.gradle.is_empty() {
            let detected = project.detected_roots.read().clone();
            let (ps, _, _) = crate::ops::build::structure_inputs(&project.root, &settings, &detected);
            artifacts.extend(project_web_artifacts(&ps));
        }
        let id = config
            .extras
            .params
            .get("artifact")
            .filter(|s| !s.is_empty())
            .cloned()
            .or_else(|| artifacts.first().map(|a| a.id.clone()))
            .ok_or_else(|| IdeError::invalid("Choose a WAR artifact"))?;
        // One deployment of the config (`ide_run::tomcat::deployment_configs`); its build records go to its own directory.
        let base = ide_run::tomcat::effective_base_dir(&project.root, &project.cache_dir, &config)?;
        let base = ide_run::tomcat::state_dir(&base, &config);
        if let Some(name) = id.strip_prefix(PROJECT_ARTIFACT) {
            let detected = project.detected_roots.read().clone();
            build_project_war(
                &project.root,
                &settings,
                &detected,
                name,
                &base,
                &project.build_cache_dir(),
                &service,
                &data_dir,
                Some(&project.sink),
                &token,
                &events,
            )?;
            return Ok(None);
        }
        // "Build before launch" is skipped when the built WAR is already newer than
        // the sources of every module in the build and Maven's options (its profiles) are the same.
        let modules: Vec<std::path::PathBuf> = model
            .maven
            .iter()
            .flat_map(|m| m.projects.iter().map(|p| p.dir.as_str()))
            .chain(model.gradle.iter().flat_map(|g| g.projects.iter().map(|p| p.dir.as_str())))
            .map(std::path::PathBuf::from)
            .collect();
        if !force_full
            && ide_build::web::built_with_current_options(&model, &id, &base)
            && ide_run::tomcat::artifact_is_current(&project.root, &base, &config, &modules)
        {
            return Ok(None);
        }
        let mut plan = ide_build::web::build(&project.root, &model, &id, &base)?;
        plan.env.extend(config.env.clone());
        let mut build = RunConfig {
            id: match config.extras.params.get("deploymentIndex") {
                Some(i) => format!("tomcat-build:{}:{i}", config.id),
                None => format!("tomcat-build:{}", config.id),
            },
            name: format!("Build {}", config.name),
            kind: if id.starts_with("maven:") { "maven" } else { "gradle" }.into(),
            command: plan.command.clone(),
            args: vec![],
            cwd: Some(std::path::PathBuf::from(&plan.cwd).into()),
            env: plan.env.clone(),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: ide_run::RunExtras {
                include_system_env: config.extras.include_system_env,
                env_files: config.extras.env_files,
                ..Default::default()
            },
        };
        plan.resolve_project(&project.root, &ide_run::resolved_env(&project.root, &build)?, &token)?;
        build.args = plan.args;
        Ok(Some(build))
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

#[command(trust = trusted)]
pub async fn run_tomcat_update(host: &Host, window: &str, config: RunConfig, mode: String) -> IdeResult<()> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    if !host.processes.list().iter().any(|r| r.running && r.config_id == config.id) {
        return Err(IdeError::invalid("Start this Tomcat configuration before updating it"));
    }
    tokio::task::spawn_blocking(move || ide_run::tomcat::update(&project.root, &project.cache_dir, &config, &mode))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
}

#[command(trust = trusted)]
pub async fn run_tomcat_sync(
    host: &Host,
    window: &str,
    config: RunConfig,
    module: std::path::PathBuf,
    class_paths: Vec<String>,
    resources_only: bool,
) -> IdeResult<ide_run::tomcat::TomcatSyncResult> {
    // Updates a running Tomcat artifact deployment from the module's compiled output and web
    // resources (`ide_run::tomcat::sync_outputs`). `synced: false`: rebuild the WAR instead.
    host.require_trust(window)?;
    let project = host.project(window)?;
    if !host.processes.list().iter().any(|r| r.running && r.config_id == config.id) {
        return Err(IdeError::invalid("Start this Tomcat configuration before updating it"));
    }
    if config.extras.params.get("deployment").is_some_and(|v| v != "artifact") {
        return Ok(Default::default());
    }
    tokio::task::spawn_blocking(move || {
        let module = ide_core::canonicalize(project.root.join(module))?;
        let class_paths: Vec<_> =
            class_paths.iter().filter_map(|p| ide_core::canonicalize(project.root.join(p)).ok()).collect();
        let base = ide_run::tomcat::effective_base_dir(&project.root, &project.cache_dir, &config)?;
        let state = ide_run::tomcat::state_dir(&base, &config);
        // The build model maps each dependency module's output to the archive packaging it.
        let (cached_output, lib_modules) = match crate::ops::build::workspace::scope_for(&project, &module) {
            Ok(scope) => {
                let model = crate::ops::build::load_synced(&scope);
                let cached = ide_build::jbuild::recorded_main_output(&scope.root, &scope.cache, &model, &module)
                    .and_then(|dir| ide_core::canonicalize(dir).ok())
                    .filter(|dir| class_paths.contains(dir));
                let libs = tomcat_lib_modules(
                    &scope.root,
                    &scope.cache,
                    &model,
                    &class_paths,
                    &module,
                    cached.as_deref(),
                    &state,
                );
                (cached, libs)
            }
            Err(_) => (None, Vec::new()),
        };
        ide_run::tomcat::sync_outputs(
            &state,
            &module,
            &class_paths,
            cached_output.as_deref(),
            resources_only,
            &lib_modules,
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Maps dependency modules' class output directories to the archives that package them in the
/// exploded deployment under `state` (`WEB-INF/lib/<name>.jar`). A directory the build model
/// cannot attribute to an archive is left out: `sync_outputs` then rebuilds the WAR for it.
fn tomcat_lib_modules(
    root: &std::path::Path,
    cache: &std::path::Path,
    model: &ide_build::BuildModel,
    class_paths: &[std::path::PathBuf],
    module: &std::path::Path,
    own_output: Option<&std::path::Path>,
    state: &std::path::Path,
) -> Vec<ide_run::tomcat::LibModule> {
    let lib = state.join("deployment/WEB-INF/lib");
    let is_own = |p: &std::path::Path| own_output.map_or_else(|| p.starts_with(module), |out| p == out);
    let dirs: Vec<&std::path::PathBuf> = class_paths.iter().filter(|p| p.is_dir() && !is_own(p)).collect();
    if dirs.is_empty() {
        return Vec::new();
    }
    // Maven modules name their archive `<artifactId>-<version>.jar` by default; match the
    // project's recorded output directory (or Maven's `target/classes`) to that name.
    let maven_outputs: Vec<(std::path::PathBuf, String, String)> = model
        .maven
        .iter()
        .flat_map(|m| m.projects.iter())
        .filter_map(|p| {
            let dir = root.join(&p.dir);
            let recorded = ide_build::jbuild::recorded_main_output(root, cache, model, &dir)
                .and_then(|out| ide_core::canonicalize(out).ok());
            let default = ide_core::canonicalize(dir.join("target/classes")).ok();
            let output = recorded.or(default)?;
            Some((output, p.artifact_id.clone(), p.version.clone()))
        })
        .collect();
    let mut mapped = Vec::new();
    for dir in dirs {
        let named = maven_outputs.iter().find(|(output, ..)| output == dir).and_then(|(_, artifact_id, version)| {
            let exact = format!("{artifact_id}-{version}.jar");
            lib.join(&exact).is_file().then_some(exact).or_else(|| unique_artifact_jar(&lib, artifact_id))
        });
        let jar = named.or_else(|| matching_lib_jar(&lib, dir));
        if let Some(jar) = jar {
            mapped.push(ide_run::tomcat::LibModule {
                output: dir.clone(),
                jar: std::path::PathBuf::from("WEB-INF/lib").join(jar),
            });
        }
    }
    mapped
}

/// The only jar in `lib` named `<artifactId>.jar` or `<artifactId>-<some version>.jar`: matches a module whose
/// archive has another version, classifier or final name than the build model reports.
fn unique_artifact_jar(lib: &std::path::Path, artifact_id: &str) -> Option<String> {
    let prefix = format!("{artifact_id}-");
    let bare = format!("{artifact_id}.jar");
    let mut found = None;
    for entry in std::fs::read_dir(lib).ok()?.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        // `core` is not the module of `core-utils-1.0.jar`.
        let versioned = name.strip_prefix(&prefix).is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()));
        if name.ends_with(".jar") && (name == bare || versioned) {
            if found.is_some() {
                return None;
            }
            found = Some(name);
        }
    }
    found
}

/// The jar in `lib` whose entries include most files of the output directory `dir` (classes and
/// resources, since a module can package only resources), when exactly one archive matches best
/// (for a module whose archive name isn't `<artifactId>-<version>`).
fn matching_lib_jar(lib: &std::path::Path, dir: &std::path::Path) -> Option<String> {
    let mut files = Vec::new();
    collect_output_files(dir, dir, &mut files);
    if files.is_empty() {
        return None;
    }
    let mut best: Option<(String, usize)> = None;
    let mut tie = false;
    for entry in std::fs::read_dir(lib).ok()?.flatten() {
        let path = entry.path();
        if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("jar")) {
            continue;
        }
        let Ok(file) = std::fs::File::open(&path) else { continue };
        let Ok(mut archive) = zip::ZipArchive::new(std::io::BufReader::new(file)) else { continue };
        let hits = files.iter().filter(|rel| archive.by_name(rel).is_ok()).count();
        // A few shared files don't make a library the module's archive.
        if hits * 2 <= files.len() {
            continue;
        }
        let Some(name) = path.file_name().map(|n| n.to_string_lossy().into_owned()) else { continue };
        if best.as_ref().is_some_and(|(_, n)| *n == hits) {
            tie = true;
        }
        if best.as_ref().is_none_or(|(_, n)| hits > *n) {
            best = Some((name, hits));
            tie = false;
        }
    }
    if tie { None } else { best.map(|(name, _)| name) }
}

/// Files below `dir`, as `/`-separated paths relative to `root`.
fn collect_output_files(root: &std::path::Path, dir: &std::path::Path, files: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            collect_output_files(root, &path, files);
        } else if kind.is_file()
            && let Ok(rel) = path.strip_prefix(root)
        {
            files.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
}

#[command(trust = trusted)]
pub async fn run_tomcat_log(
    host: &Host,
    window: &str,
    config: RunConfig,
    log_kind: String,
    current_file: Option<String>,
    offset: u64,
) -> IdeResult<ide_run::tomcat::TomcatLogChunk> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    tokio::task::spawn_blocking(move || {
        ide_run::tomcat::read_log(
            &project.root,
            &project.cache_dir,
            &config,
            &log_kind,
            current_file.as_deref(),
            offset,
        )
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

#[command(trust = trusted)]
pub async fn run_tomcat_deployments(
    host: &Host,
    window: &str,
    config: RunConfig,
) -> IdeResult<Vec<ide_run::tomcat::TomcatDeploymentInfo>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    tokio::task::spawn_blocking(move || ide_run::tomcat::deployment_info(&project.root, &project.cache_dir, &config))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
}

#[command(trust = trusted)]
pub async fn run_tomcat_deployment_action(
    host: &Host,
    window: &str,
    config: RunConfig,
    deployment_index: u32,
    action: String,
) -> IdeResult<ide_run::tomcat::TomcatDeploymentInfo> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    if !host.processes.list().iter().any(|r| r.running && r.config_id == config.id) {
        return Err(IdeError::invalid("Start this Tomcat configuration before updating it"));
    }
    tokio::task::spawn_blocking(move || {
        ide_run::tomcat::deployment_action(&project.root, &project.cache_dir, &config, deployment_index, &action)
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

ide_command::domain!(
    run_commands:
    run_application_build,
    run_application_publish,
    run_dotnet_discover_tests,
    run_dotnet_resolve,
    run_xcode_test_results,
    run_env_files,
    run_gradle_init_script,
    run_gradle_jvm_args_script,
    run_import_configs,
    run_import_sources,
    run_save_templates,
    run_system_env,
    run_templates,
    run_test_reports,
    run_tomcat_artifacts,
    run_tomcat_build,
    run_tomcat_deployment_action,
    run_tomcat_deployments,
    run_tomcat_home,
    run_tomcat_installations,
    run_tomcat_log,
    run_tomcat_sync,
    run_tomcat_update,
);

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::settings::{ArtifactConfig, ArtifactKind, FacetConfig, Settings};
    use std::io::Write;

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reading_test_reports_does_not_stop_unrelated_runs() {
        use ide_core::RunId;
        use std::{sync::Arc, time::Duration};

        async fn exit_code(host: &Host, id: RunId) -> Option<i32> {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Some(code) = host.processes.exit_code(id).unwrap() {
                        break code;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap()
        }

        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let main = base.join("main");
        let other = base.join("other");
        let host = Arc::new(Host::new(crate::HostConfig::for_test(&base)));
        for (window, root) in [("main", &main), ("other", &other)] {
            std::fs::create_dir(root).unwrap();
            host.trust.decide(root, true, false).unwrap();
            host.open_project(window, root).unwrap();
        }

        let config = |id: &str, script: &str, terminal, is_test| RunConfig {
            id: id.into(),
            name: id.into(),
            kind: "shell".into(),
            command: "/bin/sh".into(),
            args: vec!["-ec".into(), script.into()],
            cwd: None,
            env: Default::default(),
            detected: false,
            is_test,
            debug_adapter: None,
            allow_parallel: false,
            extras: ide_run::RunExtras {
                emulate_terminal: terminal,
                test_runner: if is_test { Some("jvm".into()) } else { None },
                ..Default::default()
            },
        };
        let waiting = "while [ ! -f release ]; do sleep 0.02; done";
        let mut runs = Vec::new();
        for (window, terminal) in [("main", false), ("other", true)] {
            let info = crate::ops::run::run_start(
                &host,
                window,
                config(window, waiting, terminal, false),
                crate::ops::Channel::new(|_| {}),
                None,
            )
            .await
            .unwrap();
            runs.push(info.id);
        }
        let test = crate::ops::run::run_start(
            &host,
            "main",
            config(
                "test",
                r#"mkdir -p target/surefire-reports
                printf '%s' '<testcase classname="Example" name="passes"/>' > target/surefire-reports/TEST-Example.xml"#,
                false,
                true,
            ),
            crate::ops::Channel::new(|_| {}),
            None,
        )
        .await
        .unwrap();
        assert_eq!(exit_code(&host, test.id).await, Some(0));

        let reports = run_test_reports(&host, "main", None, 0.0, Some(test.id)).await.unwrap();
        assert_eq!(reports.into_iter().map(|r| r.name).collect::<Vec<_>>(), ["passes"]);
        for root in [&main, &other] {
            std::fs::write(root.join("release"), "").unwrap();
        }
        for id in runs {
            assert_eq!(exit_code(&host, id).await, Some(0), "reading reports must not interrupt a live process");
        }
        host.close_project("main");
        host.close_project("other");
    }

    fn fake_tomcat(home: &std::path::Path) {
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::create_dir_all(home.join("conf")).unwrap();
        std::fs::create_dir_all(home.join("lib")).unwrap();
        std::fs::write(home.join("bin/catalina.sh"), "").unwrap();
        std::fs::write(home.join("bin/catalina.bat"), "").unwrap();
        let server = "<Server port='8005'><Service><Connector port='8080'/><Engine name='Catalina'><Host name='localhost'/></Engine></Service></Server>";
        std::fs::write(home.join("conf/server.xml"), server).unwrap();
        let mut zip = zip::ZipWriter::new(std::fs::File::create(home.join("lib/catalina.jar")).unwrap());
        zip.start_file("org/apache/catalina/util/ServerInfo.properties", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"server.info=Apache Tomcat/10.1").unwrap();
        zip.finish().unwrap();
    }

    #[test]
    fn project_structure_war_and_exploded_artifacts_survive_tomcat_prepare() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join("EJSH");
        let cache = root.parent().unwrap().join("cache");
        let tomcat_home = root.parent().unwrap().join("tomcat-home");
        fake_tomcat(&tomcat_home);

        std::fs::create_dir_all(root.join("WebRoot/WEB-INF")).unwrap();
        std::fs::write(root.join("WebRoot/WEB-INF/web.xml"), "<web-app/>").unwrap();
        std::fs::write(root.join("WebRoot/index.jsp"), "<h1>ok</h1>").unwrap();

        let mut settings = Settings::default();
        settings.project_structure.facets.push(FacetConfig {
            kind: "web".into(),
            module: ".".into(),
            descriptor: "WebRoot/WEB-INF/web.xml".into(),
            descriptor_version: String::new(),
            web_root: "WebRoot".into(),
        });
        settings.project_structure.artifacts.push(ArtifactConfig {
            name: "EJSH:war exploded".into(),
            kind: ArtifactKind::WarExploded,
            module: ".".into(),
            output_directory: "out/artifacts/EJSH_war_exploded".into(),
            ..Default::default()
        });
        settings.project_structure.artifacts.push(ArtifactConfig {
            name: "EJSH:war".into(),
            kind: ArtifactKind::War,
            module: ".".into(),
            output_directory: "out/artifacts/EJSH_war".into(),
            ..Default::default()
        });

        for (artifact_name, expect_exploded_dir) in [("EJSH:war exploded", true), ("EJSH:war", false)] {
            let mut config = RunConfig {
                id: format!("tomcat-{artifact_name}"),
                name: "Tomcat".into(),
                kind: "tomcat".into(),
                command: "catalina".into(),
                args: vec![],
                cwd: None,
                env: Default::default(),
                detected: false,
                is_test: false,
                debug_adapter: None,
                allow_parallel: false,
                extras: Default::default(),
            };
            config.extras.params.insert("tomcatHome".into(), tomcat_home.to_string_lossy().into_owned());
            config.extras.params.insert("deployment".into(), "artifact".into());
            config.extras.params.insert("artifact".into(), format!("{PROJECT_ARTIFACT}{artifact_name}"));
            config.extras.params.insert("artifactName".into(), "EJSH".into());
            config.extras.params.insert("httpPort".into(), "8080".into());

            let base = ide_run::tomcat::effective_base_dir(&root, &cache, &config).unwrap();
            let state = ide_run::tomcat::state_dir(&base, &config);
            let service = ide_build::jbuild::JavaBuildService::default();
            build_project_war(
                &root,
                &settings,
                &[],
                artifact_name,
                &state,
                &cache.join("build"),
                &service,
                &cache.join("data"),
                None,
                &ide_core::CancellationToken::new(),
                &|_| {},
            )
            .unwrap();

            // `prepare` deletes and recreates `base`; the built artifact must remain intact.
            ide_run::tomcat::prepare(&root, &cache, &mut config).unwrap();
            let catalina_base = std::path::PathBuf::from(&config.env["CATALINA_BASE"]);
            let ctx = std::fs::read_to_string(catalina_base.join("conf/Catalina/localhost/EJSH.xml")).unwrap();
            if expect_exploded_dir {
                let expected = root.join("out/artifacts/EJSH_war_exploded");
                assert!(expected.join("WEB-INF/web.xml").is_file());
                assert!(ctx.contains(expected.to_string_lossy().as_ref()), "{ctx}");
            } else {
                assert!(root.join("out/artifacts/EJSH_war/EJSH.war").is_file());
                assert!(catalina_base.join("deployment/WEB-INF/web.xml").is_file());
                assert!(ctx.contains("deployment"), "{ctx}");
            }
        }
    }

    #[test]
    fn build_project_war_streams_build_events_and_honors_cancellation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join("EJSH");
        let cache = root.parent().unwrap().join("cache");
        std::fs::create_dir_all(root.join("WebRoot/WEB-INF")).unwrap();
        std::fs::write(root.join("WebRoot/WEB-INF/web.xml"), "<web-app/>").unwrap();
        std::fs::write(root.join("WebRoot/index.jsp"), "<h1>ok</h1>").unwrap();

        let mut settings = Settings::default();
        settings.project_structure.facets.push(FacetConfig {
            kind: "web".into(),
            module: ".".into(),
            descriptor: "WebRoot/WEB-INF/web.xml".into(),
            descriptor_version: String::new(),
            web_root: "WebRoot".into(),
        });
        settings.project_structure.artifacts.push(ArtifactConfig {
            name: "EJSH:war exploded".into(),
            kind: ArtifactKind::WarExploded,
            module: ".".into(),
            output_directory: "out/artifacts/EJSH_war_exploded".into(),
            ..Default::default()
        });

        let state = cache.join("tomcat/state");
        let service = ide_build::jbuild::JavaBuildService::default();
        let events = std::sync::Mutex::new(Vec::new());
        build_project_war(
            &root,
            &settings,
            &[],
            "EJSH:war exploded",
            &state,
            &cache.join("build"),
            &service,
            &cache.join("data"),
            None,
            &ide_core::CancellationToken::new(),
            &|e| events.lock().unwrap().push(e),
        )
        .unwrap();
        let streamed = events.into_inner().unwrap();
        assert!(streamed.iter().any(|e| matches!(e, ide_build::compile::BuildEvent::Started { .. })));
        assert!(streamed.iter().any(|e| matches!(e, ide_build::compile::BuildEvent::Step { .. })));
        assert!(streamed.iter().any(|e| matches!(e, ide_build::compile::BuildEvent::Progress { .. })));

        let cancelled = ide_core::CancellationToken::new();
        cancelled.cancel();
        let err = build_project_war(
            &root,
            &settings,
            &[],
            "EJSH:war exploded",
            &state,
            &cache.join("build"),
            &service,
            &cache.join("data"),
            None,
            &cancelled,
            &|_| {},
        )
        .unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    }

    #[test]
    fn tomcat_lib_modules_map_dependency_outputs_to_their_archives() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        let cache = root.join("cache");
        let state = root.join("state");
        let lib = state.join("deployment/WEB-INF/lib");
        std::fs::create_dir_all(&lib).unwrap();
        let write = |rel: &str, text: &str| {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write(
            "pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>p</artifactId><version>1.0</version><packaging>pom</packaging><modules><module>common</module><module>web</module></modules></project>",
        );
        write(
            "common/pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>p</artifactId><version>1.0</version></parent><artifactId>common</artifactId></project>",
        );
        write(
            "web/pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>p</artifactId><version>1.0</version></parent><artifactId>web</artifactId><packaging>war</packaging></project>",
        );
        write("common/target/classes/demo/Core.class", "core");
        write("web/target/classes/demo/App.class", "app");
        let write_jar = |name: &str, entries: &[&str]| {
            let mut w = zip::ZipWriter::new(std::fs::File::create(lib.join(name)).unwrap());
            for entry in entries {
                w.start_file(*entry, zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut w, b"old").unwrap();
            }
            w.finish().unwrap();
        };
        write_jar("common-1.0.jar", &["demo/Core.class"]);
        let model = ide_build::load(&root, &cache, None);
        let common = ide_core::canonicalize(root.join("common/target/classes")).unwrap();
        let web = ide_core::canonicalize(root.join("web/target/classes")).unwrap();
        let module = ide_core::canonicalize(root.join("web")).unwrap();
        let paths = [common.clone(), web.clone()];
        let mapped = tomcat_lib_modules(&root, &cache, &model, &paths, &module, None, &state);
        assert_eq!(
            mapped,
            [ide_run::tomcat::LibModule { output: common.clone(), jar: "WEB-INF/lib/common-1.0.jar".into() }]
        );

        // A module whose archive isn't named after its Maven coordinates matches by content.
        std::fs::remove_file(lib.join("common-1.0.jar")).unwrap();
        write_jar("custom.jar", &["demo/Core.class"]);
        let mapped = tomcat_lib_modules(&root, &cache, &model, &paths, &module, None, &state);
        assert_eq!(mapped[0].jar, std::path::PathBuf::from("WEB-INF/lib/custom.jar"));

        // Two archives carrying the module's classes: ambiguous, left to the WAR rebuild.
        write_jar("copy.jar", &["demo/Core.class"]);
        assert!(tomcat_lib_modules(&root, &cache, &model, &paths, &module, None, &state).is_empty());
    }

    #[test]
    fn tomcat_lib_modules_map_resource_only_outputs_to_their_archives() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        let cache = root.join("cache");
        let state = root.join("state");
        let lib = state.join("deployment/WEB-INF/lib");
        std::fs::create_dir_all(&lib).unwrap();
        let write = |rel: &str, text: &str| {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write(
            "pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>p</artifactId><version>1.0</version><packaging>pom</packaging><modules><module>assets</module><module>web</module></modules></project>",
        );
        write(
            "assets/pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>p</artifactId><version>1.0</version></parent><artifactId>assets</artifactId></project>",
        );
        write(
            "web/pom.xml",
            "<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>p</artifactId><version>1.0</version></parent><artifactId>web</artifactId><packaging>war</packaging></project>",
        );
        write("assets/target/classes/static/app.js", "console.log(1)");
        write("assets/target/classes/messages.properties", "a=b");
        write("web/target/classes/demo/App.class", "app");
        let write_jar = |name: &str, entries: &[&str]| {
            let mut w = zip::ZipWriter::new(std::fs::File::create(lib.join(name)).unwrap());
            for entry in entries {
                w.start_file(*entry, zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut w, b"old").unwrap();
            }
            w.finish().unwrap();
        };
        let model = ide_build::load(&root, &cache, None);
        let assets = ide_core::canonicalize(root.join("assets/target/classes")).unwrap();
        let web = ide_core::canonicalize(root.join("web/target/classes")).unwrap();
        let module = ide_core::canonicalize(root.join("web")).unwrap();
        let paths = [assets.clone(), web.clone()];
        // A resource-only module has no classes: its resource entries identify its archive.
        write_jar("custom-assets.jar", &["static/app.js", "messages.properties"]);
        let mapped = tomcat_lib_modules(&root, &cache, &model, &paths, &module, None, &state);
        assert_eq!(
            mapped,
            [ide_run::tomcat::LibModule { output: assets.clone(), jar: "WEB-INF/lib/custom-assets.jar".into() }]
        );
        // Two archives carrying the same resources: ambiguous, left to the WAR rebuild.
        write_jar("copy.jar", &["static/app.js", "messages.properties"]);
        assert!(tomcat_lib_modules(&root, &cache, &model, &paths, &module, None, &state).is_empty());
        // A unique `<artifactId>-*.jar` matches even when the model's version differs.
        std::fs::remove_file(lib.join("custom-assets.jar")).unwrap();
        std::fs::remove_file(lib.join("copy.jar")).unwrap();
        write_jar("assets-2.0.jar", &["static/app.js", "messages.properties"]);
        let mapped = tomcat_lib_modules(&root, &cache, &model, &paths, &module, None, &state);
        assert_eq!(mapped[0].jar, std::path::PathBuf::from("WEB-INF/lib/assets-2.0.jar"));
        // Another library whose name only starts with the artifact's.
        std::fs::remove_file(lib.join("assets-2.0.jar")).unwrap();
        write_jar("assets-pipeline-3.1.jar", &["other.txt"]);
        assert!(tomcat_lib_modules(&root, &cache, &model, &paths, &module, None, &state).is_empty());
    }
}
