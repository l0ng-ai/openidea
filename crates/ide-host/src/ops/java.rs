//! Java launch support: classpath / JDK resolution and the java-debug server (jdtls).
pub mod bytecode;
pub(crate) mod cache;

use crate::Host;
use ide_command::command;

use super::Channel;
use super::build::{load, with_maven_sync_options, workspace};
use super::library_classes;
use cache::LaunchEvents;
use ide_build::BuildModel;
use ide_build::compile::{self, BuildEvent};
use ide_build::jbuild::{
    Built, EachBuilt, JavaBuild, JavaBuildService, LaunchOutputs, SourceSet, Target, java_sources,
};
use ide_core::error::ErrorKind;
use ide_core::settings::Settings;
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath, RequestId};
use ide_lsp::jdtls::{JavaBuildStatus, JavaLaunchInfo};
use ide_run::BuildPolicy;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// Converts a WHATWG encoding label to the Java charset name `javac -encoding` expects.
pub(super) fn javac_charset(label: &str) -> String {
    match encoding_rs::Encoding::for_label(label.as_bytes()).map_or("UTF-8", |encoding| encoding.name()) {
        // `UTF-16` reads the byte order mark; the LE/BE charsets reject it.
        "UTF-16LE" | "UTF-16BE" => "UTF-16".to_owned(),
        name => name.to_owned(),
    }
}

/// The editor’s encoding for a single Java source, expressed as a Java charset name.
pub(super) fn source_encoding(documents: &ide_workspace::Documents, file: &Path) -> String {
    let label = match documents.by_path(file) {
        Some(id) => documents.snapshot(id).map(|doc| doc.encoding),
        None => documents.load_file(file).map(|loaded| loaded.encoding),
    };
    label.map_or_else(|_| "UTF-8".to_owned(), |label| javac_charset(&label))
}

/// Fallback `javac` encoding for `path` inside `canonical_root` from Settings › File Encodings:
/// path mapping first, else the project's encoding (never the outside-project global fallback).
fn javac_encoding_from_defaults(
    defaults: &ide_workspace::file_defaults::FileDefaults,
    canonical_root: &Path,
    path: &Path,
) -> String {
    let target = ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let configured = defaults.configured_encoding_for(&target);
    let label = match configured.source {
        ide_workspace::file_defaults::EncodingSource::Global => defaults.project_encoding_for(canonical_root).label,
        _ => configured.label,
    };
    javac_charset(label)
}

#[cfg(test)]
pub(super) fn javac_encoding_for(root: &Path, settings: &Settings, path: &Path) -> String {
    let canonical_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let defaults = ide_workspace::file_defaults::FileDefaults::from_settings(settings, Some(&canonical_root));
    javac_encoding_from_defaults(&defaults, &canonical_root, path)
}

/// Cancellable with `cancel_request(request)`.
/// Builds according to `policy`, then resolves the runtime (or test)
/// classpath and the JDK of the module at `module` (absolute, or relative to the project root).
/// A module with Kotlin / Groovy / Scala sources is built by its build system, whose class directories come first.
/// The build streams its console, messages and progress on `on_event` while it runs; a launch
/// whose build another launch's build joins receives that build's events.
/// `gradle`: Gradle runs the program, so Gradle builds the module even when it has a POM too.
/// Run and Debug build a module the same way, so HotSwap reloads classes of the compiler whose
/// classes the program runs.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn java_resolve_launch(
    host: &Host,
    window: &str,
    module: PathBuf,
    test: bool,
    policy: BuildPolicy,
    request: RequestId,
    include_provided: bool,
    gradle: bool,
    on_event: Channel<BuildEvent>,
) -> IdeResult<JavaLaunchInfo> {
    // Resources a Gradle build filters or renames are processed by Gradle, replacing the language
    // server's plain copies.
    host.require_trust(window)?;
    let cancel = host.begin_project_request(window, request);
    let events: LaunchEvents = std::sync::Arc::new(move |event| {
        let _ = on_event.send(event);
    });
    let result =
        resolve_launch(host, window, module, test, policy, include_provided, gradle, &cancel, Some(events)).await;
    host.end_request(request);
    result
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn resolve_launch(
    host: &Host,
    window: &str,
    module: PathBuf,
    test: bool,
    policy: BuildPolicy,
    include_provided: bool,
    gradle: bool,
    cancel: &CancellationToken,
    events: Option<LaunchEvents>,
) -> IdeResult<JavaLaunchInfo> {
    let started = std::time::Instant::now();
    let progress = |message: &str| {
        if let Some(events) = &events {
            events(BuildEvent::Progress { message: message.to_owned(), fraction: None });
        }
    };
    progress("Resolving the module");
    let project = host.project(window)?;
    let module = ide_core::project_roots::resolve(&project.root, &module);
    let (scope, mut model) = {
        let (project, module) = (project.clone(), module.clone());
        tokio::task::spawn_blocking(move || super::build::workspace_links::scope_and_model(&project, &module, gradle))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))??
    };
    let scope = std::sync::Arc::new(scope);
    if gradle {
        model.maven = None;
    }
    // Before a Java file is opened, the server preferred over jdtls may not be known to be missing yet:
    // in a project without a build tool only jdtls can resolve the classpath then.
    if !project.lsp.java_served_by_jdtls(&module) {
        project.lsp.java_debug_uses_analyzer(&module).await?;
    }
    if !project.lsp.java_served_by_jdtls(&module) {
        return resolve_launch_without_jdtls(
            host,
            &project,
            module,
            scope,
            model,
            test,
            policy,
            include_provided,
            cancel,
            events,
        )
        .await;
    }
    let launches = project.java_launches.for_cache(&scope.cache);
    let prefer_maven = scope.settings.languages.java.maven.delegate_build;
    // A launch builds incrementally unless the configuration asks for Rebuild or NoBuild.
    let build = policy != BuildPolicy::NoBuild;
    let full = policy == BuildPolicy::Rebuild;
    let build_kind = if full { compile::BuildKind::Rebuild } else { compile::BuildKind::Build };
    let (model, external, mut delegated, is_maven, non_java, served, needs_cleanup) = {
        let scope = scope.clone();
        let launches = launches.clone();
        let module = module.clone();
        tokio::task::spawn_blocking(move || {
            launches.snapshots.lock().initialize();
            let root = &scope.root;
            let non_java = build && compile::launch_has_non_java_sources(root, &model, &module, test);
            let is_maven = is_maven_module(root, &model, &module);
            let served = served_by_service(root, &model, &scope.settings, &module);
            let needs_cleanup = build && is_maven && cache::needs_cleanup(root, &scope.cache, &model, &module, test);
            let delegated =
                build && delegates_to_external_build(is_maven, policy, non_java, needs_cleanup, prefer_maven);
            let external = non_java || delegated;
            (std::sync::Arc::new(model), external, delegated, is_maven, non_java, served, needs_cleanup)
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
    };
    // A dependency-only POM has no Java project in jdtls, but is a valid launch classpath.
    if is_maven_aggregator(&scope.root, &model, &module) {
        return resolve_launch_without_jdtls(
            host,
            &project,
            module,
            scope,
            std::sync::Arc::unwrap_or_clone(model),
            test,
            policy,
            include_provided,
            cancel,
            events,
        )
        .await;
    }
    // A Maven or Gradle module is built by the IDE's Java build ([`served_by_service`]).
    // jdtls keeps building for its diagnostics.
    if served && !non_java && !needs_cleanup {
        // jdtls answers while the build runs, so its answer is usually there when that ends.
        let launched = module.clone();
        let mut server = std::pin::pin!(project.lsp.java_launch(&launched, test, false, false, false, cancel));
        let build_task = {
            let (service, data_dir, scope, model, module, cancel, events, launch_project) = (
                host.java_build.clone(),
                host.local_data_dir.clone(),
                scope.clone(),
                model.clone(),
                module.clone(),
                cancel.clone(),
                events.clone(),
                project.clone(),
            );
            tokio::task::spawn_blocking(move || {
                let on_event = |event: BuildEvent| {
                    if let Some(events) = &events {
                        events(event);
                    }
                };
                let kind = build.then_some(build_kind);
                let built = build_with_service(
                    &service,
                    &data_dir,
                    &scope,
                    &model,
                    &module,
                    test,
                    kind,
                    include_provided,
                    &cancel,
                    &on_event,
                )?;
                if build && let Some(outputs) = &built {
                    let covered =
                        launch_covered_roots(&scope.root, &model, std::slice::from_ref(&module), &outputs.class_paths);
                    publish_launch_service_diagnostics(
                        &launch_project.reported_files,
                        &launch_project.sink,
                        outputs,
                        &covered,
                        test,
                    );
                }
                Ok::<_, IdeError>(built)
            })
        };
        let (built, answer) = alongside(build_task, server.as_mut()).await;
        if let Some(outputs) = built.map_err(|e| IdeError::internal(e.to_string()))?? {
            progress("Resolving the classpath");
            let answer = async {
                match answer {
                    Some(answer) => answer,
                    None => server.await,
                }
            };
            let mut info = server_launch_extras(answer, SERVER_EXTRAS_WAIT).await?;
            let data_dir = host.local_data_dir.clone();
            let cancel = cancel.clone();
            return tokio::task::spawn_blocking(move || {
                // javac's verdict replaces JDT's, as a Maven build's does.
                if build {
                    apply_external_build_result(&mut info, outputs.failure, true);
                }
                let class_dirs: Vec<String> =
                    outputs.class_paths.iter().map(|p| p.to_string_lossy().into_owned()).collect();
                info.output_dirs = class_dirs.clone();
                info.class_paths = class_dirs;
                info.written_classes =
                    outputs.written_classes.iter().map(|p| p.to_string_lossy().into_owned()).collect();
                apply_library_classpath(&mut info, &scope.root, &scope.settings.project_structure.libraries, test);
                finish_launch(&mut info, &scope.root, &module, &scope.settings, &model, &data_dir);
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                tracing::info!(
                    total_ms = started.elapsed().as_millis(),
                    "Java launch resolved with the IDE's Java build"
                );
                Ok(info)
            })
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?;
        }
    }
    let waiting = launches.waiting.add(module.clone(), test, policy, events.clone());
    let mut external_build =
        if delegated { Some(project.lsp.java_external_build(&module, cancel).await?) } else { None };
    if build && !delegated {
        progress("Compiling with the Java language server");
    }
    let mut info = project.lsp.java_launch(&module, test, build && !delegated, full, delegated, cancel).await?;
    if info.errors.iter().any(|e| processor_recreated_a_file(&e.message)) {
        if build && !delegated && is_maven {
            // JDT runs an annotation processor again over sources it generated in the same build
            // (MapStruct over MapStruct-Plus's mappers) and fails on the file it already wrote;
            // javac doesn't, so Maven builds the module.
            tracing::info!("Annotation processing failed in JDT; building with Maven");
            delegated = true;
            external_build = Some(project.lsp.java_external_build(&module, cancel).await?);
            info = project.lsp.java_launch(&module, test, false, false, true, cancel).await?;
        }
        if delegated {
            // Maven runs the annotation processors itself; JDT's failure to rerun one is no compile error.
            drop_processor_recreate_errors(&mut info);
        }
    }
    let members = if delegated {
        build_members(&project, &scope, &model, &module, test, &waiting, cancel).await?
    } else {
        Vec::new()
    };
    let lsp_ms = started.elapsed().as_millis();
    let data_dir = host.local_data_dir.clone();
    let config = host.config_dir.clone();
    let cancel = cancel.clone();
    tokio::task::spawn_blocking(move || {
        let _external_build = external_build;
        let (root, cache, settings) = (&scope.root, &scope.cache, &scope.settings);
        let on_event = |event: BuildEvent| {
            if let Some(events) = &events {
                events(event);
            }
        };
        let local_repo = ide_sdk::apply::maven_local_repository(root, settings);
        // Module outputs the launch runs from a snapshot of: the originals must not come back.
        let mut snapshotted = Vec::new();
        // The modules of the launches sharing this build also share its classpath probe.
        let probed: Vec<PathBuf> =
            std::iter::once(module.clone()).chain(members.iter().map(|m| m.module.clone())).collect();
        let mut model = model;
        let built = if delegated {
            if prefer_maven {
                prepare_linked_launch(
                    &project,
                    &config,
                    &scope,
                    std::sync::Arc::make_mut(&mut model),
                    &probed,
                    test,
                    build_kind,
                    &cancel,
                    &on_event,
                )?;
            }
            let rebuild_on_jdt_errors = rebuild_on_jdt_errors(policy, prefer_maven, info.error_count);
            let outputs = launches.snapshots.lock().build(
                root,
                &model,
                &module,
                cache::BuildOptions { test, policy, rebuild_on_jdt_errors, members, events: events.clone() },
                local_repo.clone(),
                &cancel,
            )?;
            drop(waiting);
            if outputs.failure.is_none() {
                let covered = launch_covered_roots(root, &model, &probed, &outputs.originals);
                clear_launch_errors(&project.reported_files, &project.sink, &covered, test);
            }
            let copies = use_snapshot(&mut info, &outputs.originals, &outputs.snapshot);
            info.output_dirs = outputs.originals.iter().map(|p| p.to_string_lossy().into_owned()).collect();
            apply_external_build_result(&mut info, outputs.failure, outputs.authoritative);
            snapshotted = outputs.originals;
            copies
        } else if external {
            let built = compile::build_for_launch(root, &model, &module, test, build_kind, &cancel, &on_event)?;
            if let Some(failure) = built.failure {
                if policy != BuildPolicy::MakeAndContinueOnErrors {
                    return Err(IdeError::internal(failure));
                }
                info.build = Some(JavaBuildStatus::Failed);
                info.hints.push(failure);
            } else {
                let covered = launch_covered_roots(root, &model, std::slice::from_ref(&module), &built.class_dirs);
                clear_launch_errors(&project.reported_files, &project.sink, &covered, test);
            }
            info.output_dirs = built.class_dirs.iter().map(|p| p.to_string_lossy().into_owned()).collect();
            built.class_dirs
        } else {
            Vec::new()
        };
        let mut class_paths: Vec<String> = built.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        if delegated {
            on_event(BuildEvent::Progress { message: "Resolving the classpath".into(), fraction: None });
            // m2e runs inside jdtls on the server JDK and can resolve a different
            // Maven profile/classifier than the module build. Ask the same Maven
            // process that built the module for its runtime/test dependencies.
            let maven_cp =
                compile::module_classpaths(root, &model, &probed, test, include_provided, local_repo, cache, &cancel);
            let maven_cp = if compile::uses_linked_artifacts(&model) { Ok(maven_cp?) } else { maven_cp };
            merge_maven_launch_classpath(&mut class_paths, &mut info, maven_cp, &snapshotted)?;
        } else {
            append_unique_class_paths(&mut class_paths, std::mem::take(&mut info.class_paths));
        }
        info.class_paths = class_paths;
        apply_maven_system_classpath(&mut info, root, &model, &module);
        apply_library_classpath(&mut info, root, &settings.project_structure.libraries, test);
        if build && !delegated {
            match compile::process_launch_resources(root, &model, cache, &info.class_paths, &cancel) {
                Ok(tasks) if !tasks.is_empty() => tracing::info!(?tasks, "Processed launch resources with Gradle"),
                Ok(_) => {}
                Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
                Err(e) => info.hints.push(format!(
                    "Gradle could not process the resources, so they are used as they are in the source folders:\n{}",
                    e.message
                )),
            }
        }
        let compile_ms = started.elapsed().as_millis() - lsp_ms;
        finish_launch(&mut info, root, &module, settings, &model, &data_dir);
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        tracing::info!(
            lsp_ms,
            compile_ms,
            jdk_ms = started.elapsed().as_millis() - lsp_ms - compile_ms,
            total_ms = started.elapsed().as_millis(),
            "Java launch resolved"
        );
        Ok(info)
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// Module folders covered by a launch build: the launched module(s) plus any Maven/Gradle module
/// whose output directory was part of `class_dirs`.
fn launch_covered_roots(root: &Path, model: &BuildModel, modules: &[PathBuf], class_dirs: &[PathBuf]) -> Vec<PathBuf> {
    let mut roots = modules.to_vec();
    let mut add = |dir: PathBuf| {
        if !roots.iter().any(|existing| existing == &dir) {
            roots.push(dir);
        }
    };
    if let Some(maven) = &model.maven {
        for p in &maven.projects {
            let dir = if p.dir.is_empty() { root.to_path_buf() } else { root.join(&p.dir) };
            let target = dir.join("target");
            if class_dirs.iter().any(|c| c.starts_with(&target)) {
                add(dir);
            }
        }
    }
    for g in &model.gradle {
        for p in &g.projects {
            let dir = if p.dir.is_empty() { root.to_path_buf() } else { root.join(&p.dir) };
            let build = dir.join("build");
            if class_dirs.iter().any(|c| c.starts_with(&build)) {
                add(dir);
            }
        }
    }
    roots
}

fn in_launch_scope(path: &Path, roots: &[PathBuf], include_tests: bool) -> bool {
    roots.iter().any(|root| {
        let Ok(rel) = path.strip_prefix(root) else { return false };
        if include_tests {
            return true;
        }
        let mut comps = rel.components().filter_map(|c| c.as_os_str().to_str());
        !(matches!(comps.next(), Some("src")) && matches!(comps.next(), Some("test" | "testFixtures" | "androidTest")))
    })
}

/// Replaces `"build"` diagnostics for sources compiled (or removed) by a launch's IDE Java build,
/// clears stale non-holding errors in the covered launch scope when it succeeded, and publishes
/// any diagnostics the build produced.
fn publish_launch_service_diagnostics(
    reported: &crate::build_problems::ReportedFiles,
    sink: &ide_core::SharedSink,
    outputs: &LaunchOutputs,
    covered_roots: &[PathBuf],
    include_tests: bool,
) {
    let succeeded = outputs.failure.is_none();
    reported.clear_matching(
        |path, holds| {
            outputs.compiled_sources.contains(path)
                || !path.is_file()
                || (succeeded && !holds && in_launch_scope(path, covered_roots, include_tests))
        },
        compile::DIAGNOSTICS_SOURCE,
        sink,
    );
    for (path, items) in compile::diagnostics(&outputs.messages) {
        let holds = succeeded
            && outputs.compiled_sources.contains(&path)
            && items.iter().all(|item| item.severity != ide_core::Severity::Error);
        reported.insert(path.clone(), holds);
        sink.emit(ide_core::IdeEvent::Diagnostics {
            path: path.into(),
            source: compile::DIAGNOSTICS_SOURCE.into(),
            items,
        });
    }
}

/// Clears stale `"build"` errors (non-holding entries) in the modules a launch build just compiled
/// cleanly via Maven, Gradle or Project Structure.
fn clear_launch_errors(
    reported: &crate::build_problems::ReportedFiles,
    sink: &ide_core::SharedSink,
    covered_roots: &[PathBuf],
    include_tests: bool,
) {
    reported.clear_matching(
        |path, holds| !path.is_file() || (!holds && in_launch_scope(path, covered_roots, include_tests)),
        compile::DIAGNOSTICS_SOURCE,
        sink,
    );
}

/// Builds the launch of a Maven module with the IDE's Java build (#4078): javac in a resident
/// process with the configuration Maven gives the compiler, into Maven's own output folders.
/// `None` when the module needs Maven's own build (another compiler, a multi-release jar, a Java
/// module…), which then runs.
/// Without `kind` (no build before launch), the outputs of its last build, if any.
#[allow(clippy::too_many_arguments)]
fn build_with_service(
    service: &JavaBuildService,
    data_dir: &Path,
    scope: &workspace::Scope,
    model: &BuildModel,
    module: &Path,
    test: bool,
    kind: Option<compile::BuildKind>,
    include_provided: bool,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(BuildEvent) + Sync),
) -> IdeResult<Option<LaunchOutputs>> {
    let service =
        ServiceBuild { service, data_dir, root: &scope.root, cache: &scope.cache, settings: &scope.settings, model };
    match kind {
        Some(kind) => service.build(Target::Launch { module, test, include_provided }, kind, cancel, on_event),
        // No build: the outputs of the last one, when there was one.
        None => Ok(service
            .with(module, |build| build.recorded_launch(module, test, include_provided))
            .flatten()
            .map(|class_paths| LaunchOutputs { class_paths, ..Default::default() })),
    }
}

/// A build of the IDE's Java build service in one project (or workspace member).
pub(crate) struct ServiceBuild<'a> {
    pub service: &'a JavaBuildService,
    pub data_dir: &'a Path,
    pub root: &'a Path,
    pub cache: &'a Path,
    pub settings: &'a Settings,
    pub model: &'a BuildModel,
}

impl ServiceBuild<'_> {
    /// Runs `f` with the build, its JDKs resolved for `module`; `None` when the build jar
    /// can't be installed.
    fn with<R>(&self, module: &Path, f: impl FnOnce(&JavaBuild) -> R) -> Option<R> {
        let jar = ide_sdk::java::java_build_jar(self.data_dir)?;
        let (root, settings) = (self.root, self.settings);
        let jdk = |release: Option<u32>| {
            ide_sdk::apply::module_jdk(root, module, settings)
                .or_else(|| ide_sdk::java::pick_jdk(&ide_sdk::java::installed_jdks(), release).cloned())
                .map(|jdk| jdk.home)
        };
        let canonical_root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let file_defaults = ide_workspace::file_defaults::FileDefaults::from_settings(settings, Some(&canonical_root));
        let fallback_encoding = |path: &Path| Some(javac_encoding_from_defaults(&file_defaults, &canonical_root, path));
        let version = ide_sdk::java::java_build_version();
        let build = JavaBuild {
            root,
            model: self.model,
            cache: self.cache,
            jar: &jar,
            jar_version: &version,
            local_repo: ide_sdk::apply::maven_local_repository(root, settings),
            ignored_maven_compile_goals: &settings.languages.java.maven.ignored_compile_goals,
            javac_heap_mb: settings.build.javac_heap_mb,
            javac_vm_options: &ide_run::import::split_args(&settings.build.javac_vm_options),
            service: self.service,
            jdk: &jdk,
            fallback_encoding: Some(&fallback_encoding),
        };
        Some(f(&build))
    }

    /// Builds `target`; `None` when the build tool has to (the service doesn't build it, or failed).
    pub fn build(
        &self,
        target: Target,
        kind: compile::BuildKind,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
    ) -> IdeResult<Option<LaunchOutputs>> {
        let module = match target {
            Target::Launch { module, .. } | Target::Module(module) | Target::File(module) => module,
            Target::Project => self.root,
        };
        let Some(built) = self.with(module, |build| build.build(target, kind, cancel, on_event)) else {
            return Ok(None);
        };
        match built {
            Ok(Built::Done(outputs)) => Ok(Some(outputs)),
            Ok(Built::Unsupported(reason)) => {
                tracing::info!(module = %module.display(), reason, "Building with the build tool");
                on_event(BuildEvent::Output {
                    text: format!("The IDE's Java build can't build this, so the build tool does: {reason}\n"),
                    stderr: false,
                });
                Ok(None)
            }
            Err(e) if e.kind == ErrorKind::Cancelled => Err(e),
            Err(e) => {
                tracing::warn!(module = %module.display(), "The IDE's Java build failed: {}", e.message);
                on_event(BuildEvent::Output {
                    text: format!("The IDE's Java build failed, so the build tool builds it: {}\n", e.message),
                    stderr: true,
                });
                Ok(None)
            }
        }
    }

    /// Builds the builds `keys` one by one, see [`JavaBuild::build_each`].
    pub fn build_each(
        &self,
        keys: HashSet<String>,
        kind: compile::BuildKind,
        cancel: &CancellationToken,
        on_event: &(dyn Fn(BuildEvent) + Sync),
    ) -> IdeResult<EachBuilt> {
        self.with(self.root, |build| build.build_each(keys.clone(), kind, cancel, on_event))
            .unwrap_or_else(|| Ok(EachBuilt { left: keys, ..Default::default() }))
    }
}

/// `gradle`: without the Maven projects, which a folder with both builds belongs to.
fn load_launch_model(scope: &workspace::Scope, gradle: bool) -> BuildModel {
    let mut model = with_maven_sync_options(load(scope), &scope.cache);
    if gradle {
        model.maven = None;
    }
    model
}

#[allow(clippy::too_many_arguments)]
fn prepare_linked_launch(
    project: &crate::Project,
    config: &Path,
    scope: &workspace::Scope,
    model: &mut BuildModel,
    modules: &[PathBuf],
    test: bool,
    kind: compile::BuildKind,
    cancel: &CancellationToken,
    on_event: &(dyn Fn(BuildEvent) + Sync),
) -> IdeResult<()> {
    let Some(maven) = &model.maven else { return Ok(()) };
    let mut others = Vec::new();
    for member in workspace::scopes(project, config)? {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if member.root != scope.root {
            let linked = load_launch_model(&member, false);
            if linked.maven.is_some() {
                others.push((member.root, linked));
            }
        }
    }
    if others.is_empty() && maven.projects.iter().filter(|p| !p.aggregated).count() < 2 {
        return Ok(());
    }
    compile::prepare_linked_launch(&scope.root, model, modules, test, kind, &others, cancel, on_event)
}

fn is_maven_module(root: &Path, model: &BuildModel, module: &Path) -> bool {
    model.maven.as_ref().is_some_and(|m| m.projects.iter().any(|p| root.join(&p.dir) == module))
}

fn is_maven_aggregator(root: &Path, model: &BuildModel, module: &Path) -> bool {
    model.maven.as_ref().is_some_and(|m| m.projects.iter().any(|p| root.join(&p.dir) == module && p.packaging == "pom"))
}

/// Whether the IDE's Java build builds the module holding `path` (#4078): a Maven module unless
/// Settings › Maven › Delegate IDE build/run actions to Maven asks for Maven; a Gradle module
/// when Settings › Gradle › Build and run using asks for the IDE.
/// How long a launch whose classpath the IDE's Java build resolved waits for what jdtls adds
/// (the JDK it compiles against, the Java project root). jdtls can be busy for minutes importing
/// a Maven project (resolving plugin dependencies), and the run doesn't need it:
/// [`finish_launch`] picks the project's JDK or an installed one.
const SERVER_EXTRAS_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// Runs `main` to its end while `other` runs too: its result, and `other`'s when it finished first.
async fn alongside<A, B>(
    main: impl std::future::Future<Output = A>,
    mut other: std::pin::Pin<&mut impl std::future::Future<Output = B>>,
) -> (A, Option<B>) {
    let mut main = std::pin::pin!(main);
    tokio::select! {
        done = &mut main => (done, None),
        answer = &mut other => (main.await, Some(answer)),
    }
}

/// jdtls' launch info, or an empty one when it doesn't answer within `wait` or fails.
async fn server_launch_extras(
    server: impl std::future::Future<Output = IdeResult<JavaLaunchInfo>>,
    wait: std::time::Duration,
) -> IdeResult<JavaLaunchInfo> {
    let fallback =
        || JavaLaunchInfo { path_list_separator: if cfg!(windows) { ";" } else { ":" }.into(), ..Default::default() };
    match tokio::time::timeout(wait, server).await {
        Ok(Ok(info)) => Ok(info),
        Ok(Err(e)) if e.kind == ErrorKind::Cancelled => Err(e),
        Ok(Err(e)) => {
            tracing::warn!("Java launch without the language server's JDK: {}", e.message);
            Ok(fallback())
        }
        Err(_) => {
            tracing::info!(wait_ms = wait.as_millis(), "Java language server busy; launching without its JDK");
            Ok(fallback())
        }
    }
}

pub(crate) fn served_by_service(root: &Path, model: &BuildModel, settings: &Settings, path: &Path) -> bool {
    let maven = model.maven.iter().flat_map(|m| m.projects.iter().map(|p| (root.join(&p.dir), true)));
    let gradle = model.gradle.iter().flat_map(|g| g.projects.iter().map(|p| (root.join(&p.dir), false)));
    // The deepest module holding it; Maven's when both build the folder.
    let module = maven
        .chain(gradle)
        .filter(|(dir, _)| path.starts_with(dir))
        .max_by_key(|(dir, maven)| (dir.components().count(), *maven));
    match module {
        Some((_, true)) => !settings.languages.java.maven.delegate_build,
        Some((_, false)) => gradle_served(settings),
        None => false,
    }
}

/// Whether the IDE's Java build builds the whole project: it has Maven or Gradle builds, and
/// builds them all.
pub(crate) fn project_served_by_service(model: &BuildModel, settings: &Settings) -> bool {
    let maven = model.maven.as_ref().map(|_| !settings.languages.java.maven.delegate_build);
    let gradle = (!model.gradle.is_empty()).then(|| gradle_served(settings));
    match (maven, gradle) {
        (None, None) => false,
        (maven, gradle) => maven.unwrap_or(true) && gradle.unwrap_or(true),
    }
}

/// Whether the IDE's Java build takes the place of `step` when it doesn't build the whole project.
pub(crate) fn step_served_by_service(step: &compile::BuildStep, settings: &Settings) -> bool {
    match step.java_build() {
        Some((compile::BuildSystem::Maven, _)) => !settings.languages.java.maven.delegate_build,
        Some((compile::BuildSystem::Gradle, _)) => gradle_served(settings),
        _ => false,
    }
}

fn gradle_served(settings: &Settings) -> bool {
    settings.languages.java.gradle.run_using == ide_core::settings::GradleRunUsing::Ide
}

/// A launch of a module jdtls doesn't serve (another Java language server, or none): the
/// build tool compiles it, and the classpath comes from that server, else from Maven.
/// Dependency-only Maven POMs also use this path, without querying a Java language server.
#[allow(clippy::too_many_arguments)]
async fn resolve_launch_without_jdtls(
    host: &Host,
    project: &std::sync::Arc<crate::Project>,
    module: PathBuf,
    scope: std::sync::Arc<workspace::Scope>,
    mut model: BuildModel,
    test: bool,
    policy: BuildPolicy,
    include_provided: bool,
    cancel: &CancellationToken,
    events: Option<LaunchEvents>,
) -> IdeResult<JavaLaunchInfo> {
    let started = std::time::Instant::now();
    let kind = if policy == BuildPolicy::Rebuild { compile::BuildKind::Rebuild } else { compile::BuildKind::Build };
    let (model, built, by_service) = {
        let (scope, module, cancel, events) = (scope.clone(), module.clone(), cancel.clone(), events.clone());
        let (service, data_dir) = (host.java_build.clone(), host.local_data_dir.clone());
        let structure_project = project.clone();
        let config = host.config_dir.clone();
        tokio::task::spawn_blocking(move || {
            let aggregator = is_maven_aggregator(&scope.root, &model, &module);
            let on_event = |event: BuildEvent| {
                if let Some(events) = &events {
                    events(event);
                }
            };
            if policy == BuildPolicy::NoBuild && !aggregator {
                // Without a build tool there is nothing to ask for a classpath: the outputs of the last build.
                let built = unbuilt_by_tool(&model)
                    .then(|| {
                        let (main, tests) = compile::structure_outputs(&scope.root, &scope.settings.project_structure);
                        let mut class_dirs = if test { vec![tests, main] } else { vec![main] };
                        class_dirs.retain(|d| d.is_dir());
                        compile::LaunchBuild { class_dirs, failure: None, written_classes: Vec::new() }
                    })
                    .filter(|b| !b.class_dirs.is_empty());
                return (model, built.map(Ok), false);
            }
            if served_by_service(&scope.root, &model, &scope.settings, &module)
                && !compile::launch_has_non_java_sources(&scope.root, &model, &module, test)
            {
                match build_with_service(
                    &service,
                    &data_dir,
                    &scope,
                    &model,
                    &module,
                    test,
                    (policy != BuildPolicy::NoBuild).then_some(kind),
                    include_provided,
                    &cancel,
                    &on_event,
                ) {
                    Ok(Some(outputs)) => {
                        if policy != BuildPolicy::NoBuild {
                            let covered = launch_covered_roots(
                                &scope.root,
                                &model,
                                std::slice::from_ref(&module),
                                &outputs.class_paths,
                            );
                            publish_launch_service_diagnostics(
                                &structure_project.reported_files,
                                &structure_project.sink,
                                &outputs,
                                &covered,
                                test,
                            );
                        }
                        let built = compile::LaunchBuild {
                            class_dirs: outputs.class_paths,
                            failure: outputs.failure,
                            written_classes: outputs.written_classes,
                        };
                        return (model, Some(Ok(built)), true);
                    }
                    Ok(None) => {}
                    Err(e) => return (model, Some(Err(e)), false),
                }
            }
            if policy == BuildPolicy::NoBuild {
                return (model, None, false);
            }
            let (root, cache_dir) = (&scope.root, &scope.cache);
            if scope.settings.languages.java.maven.delegate_build
                && is_maven_module(root, &model, &module)
                && let Err(e) = prepare_linked_launch(
                    &structure_project,
                    &config,
                    &scope,
                    &mut model,
                    std::slice::from_ref(&module),
                    test,
                    kind,
                    &cancel,
                    &on_event,
                )
            {
                return (model, Some(Err(e)), false);
            }
            let local_repo = ide_sdk::apply::maven_local_repository(root, &scope.settings);
            let inputs = || cache::fingerprint(root, &model, &module, test, &local_repo, &cancel).ok().flatten();
            let before = inputs();
            if kind == compile::BuildKind::Build
                && let Some(class_dirs) =
                    before.as_ref().and_then(|current| cache::unchanged_build(root, cache_dir, &module, test, current))
            {
                tracing::info!(module = %module.display(), "Maven launch build is up to date");
                let covered = launch_covered_roots(root, &model, std::slice::from_ref(&module), &class_dirs);
                clear_launch_errors(&structure_project.reported_files, &structure_project.sink, &covered, test);
                let built = compile::LaunchBuild { class_dirs, failure: None, written_classes: Vec::new() };
                return (model, Some(Ok(built)), false);
            }
            let lost_input =
                before.as_ref().is_some_and(|current| cache::lost_input(root, cache_dir, &module, test, current));
            let kind = if lost_input { compile::BuildKind::Rebuild } else { kind };
            let built = match compile::build_for_launch(root, &model, &module, test, kind, &cancel, &on_event) {
                // No build tool: a Java project builds from its Project Structure.
                Err(e) if e.kind == ErrorKind::NotFound => {
                    let detected = if *root == structure_project.root {
                        structure_project.detected_roots.read().clone()
                    } else {
                        ide_workspace::roots::detect(root)
                    };
                    let built = super::build::structure_launch_build(
                        root,
                        &scope.settings,
                        &detected,
                        cache_dir,
                        &data_dir,
                        &service,
                        test,
                        kind,
                        &cancel,
                        &on_event,
                    );
                    match built {
                        Some(built) => {
                            if let Ok(ok) = &built
                                && ok.failure.is_none()
                            {
                                let covered =
                                    launch_covered_roots(root, &model, std::slice::from_ref(&module), &ok.class_dirs);
                                clear_launch_errors(
                                    &structure_project.reported_files,
                                    &structure_project.sink,
                                    &covered,
                                    test,
                                );
                            }
                            return (model, Some(built), false);
                        }
                        None => Err(e),
                    }
                }
                built => built,
            };
            let succeeded = built.as_ref().ok().filter(|b| b.failure.is_none());
            if let Some(ok) = succeeded {
                let covered = launch_covered_roots(root, &model, std::slice::from_ref(&module), &ok.class_dirs);
                clear_launch_errors(&structure_project.reported_files, &structure_project.sink, &covered, test);
            }
            let class_dirs = succeeded.map(|b| b.class_dirs.clone()).unwrap_or_default();
            let unchanged = succeeded
                .and(before.as_ref())
                .and_then(|before| inputs().filter(|after| before.same_inputs(after, root, &class_dirs)));
            match unchanged {
                Some(inputs) => cache::record_build(root, cache_dir, &module, test, Some(inputs), &class_dirs),
                None => cache::record_build(root, cache_dir, &module, test, before, &[]),
            }
            (model, Some(built), false)
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
    };
    let mut info =
        JavaLaunchInfo { path_list_separator: if cfg!(windows) { ";" } else { ":" }.into(), ..Default::default() };
    let mut class_paths = Vec::new();
    match built {
        None => {}
        Some(Err(e)) if e.kind == ErrorKind::Cancelled => return Err(e),
        Some(Err(e)) => {
            return Err(IdeError::unavailable(format!(
                "Cannot build the module: {}. It needs a Maven or Gradle build, or Java sources and a JDK to compile them",
                e.message
            )));
        }
        Some(Ok(built)) => {
            let status = match built.failure {
                None => JavaBuildStatus::Succeeded,
                Some(failure) if policy == BuildPolicy::MakeAndContinueOnErrors => {
                    info.hints.push(failure);
                    JavaBuildStatus::Failed
                }
                Some(failure) => return Err(IdeError::internal(failure)),
            };
            if policy != BuildPolicy::NoBuild {
                info.build = Some(status);
            }
            info.output_dirs = built.class_dirs.iter().map(|p| p.to_string_lossy().into_owned()).collect();
            info.written_classes = built.written_classes.iter().map(|p| p.to_string_lossy().into_owned()).collect();
            class_paths.extend(built.class_dirs.iter().map(|p| p.to_string_lossy().into_owned()));
        }
    }
    let build_ms = started.elapsed().as_millis();
    if let Some(events) = &events {
        events(BuildEvent::Progress { message: "Resolving the classpath".into(), fraction: None });
    }
    let aggregator = is_maven_aggregator(&scope.root, &model, &module);
    let from_server = if aggregator { None } else { project.lsp.java_server_classpath(&module, test, cancel).await? };
    let data_dir = host.local_data_dir.clone();
    let cancel = cancel.clone();
    tokio::task::spawn_blocking(move || {
        let (root, cache, settings) = (&scope.root, &scope.cache, &scope.settings);
        let is_maven = is_maven_module(root, &model, &module);
        // Without a build tool or a server classpath, the outputs and libraries are the whole classpath.
        let by_service = by_service || (unbuilt_by_tool(&model) && from_server.is_none());
        let delegated_maven = !by_service && settings.languages.java.maven.delegate_build && is_maven;
        let probe = || {
            let local_repo = ide_sdk::apply::maven_local_repository(root, settings);
            if aggregator && policy == BuildPolicy::NoBuild {
                compile::module_classpath_without_build(root, &model, &module, test, include_provided, cache, &cancel)
            } else {
                compile::module_classpath(root, &model, &module, test, include_provided, local_repo, cache, &cancel)
            }
        };
        let linked = compile::uses_linked_artifacts(&model).then(probe).transpose()?;
        apply_without_jdtls_classpath(
            &mut class_paths,
            &mut info,
            from_server,
            by_service,
            is_maven,
            delegated_maven,
            || linked.map_or_else(probe, Ok),
        )?;
        info.class_paths = class_paths;
        if !by_service && !is_maven && model.gradle_for_module(root, &module).is_some() {
            let built = info.output_dirs.iter().map(PathBuf::from).collect();
            let used: Vec<_> = info.class_paths.iter().chain(&info.module_paths).map(PathBuf::from).collect();
            info.output_dirs = compile::gradle_launch_output_dirs(root, &model, built, &used)
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
        }
        if !by_service {
            apply_maven_system_classpath(&mut info, root, &model, &module);
        }
        if unbuilt_by_tool(&model) {
            // Run on the JDK that compiled the classes, whatever the server reports.
            let (ps, _, jdk) = crate::ops::build::structure_inputs(root, settings, &[]);
            if let Some(jdk) = jdk {
                info.java_home = Some(jdk.home.into());
            }
            apply_library_classpath(&mut info, root, &unmanaged_libraries(root, &ps), test);
        } else {
            apply_library_classpath(&mut info, root, &settings.project_structure.libraries, test);
        }
        finish_launch(&mut info, root, &module, settings, &model, &data_dir);
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        tracing::info!(build_ms, total_ms = started.elapsed().as_millis(), "Java launch resolved without jdtls");
        Ok(info)
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

fn unbuilt_by_tool(model: &BuildModel) -> bool {
    model.maven.as_ref().is_none_or(|m| m.projects.is_empty()) && model.gradle.is_empty() && model.sbt.is_empty()
}

/// The Project Structure libraries of a project without a build tool; with none configured, the
/// jars in `lib`, which jdtls references by default.
pub(crate) fn unmanaged_libraries(
    root: &Path,
    ps: &ide_core::settings::ProjectStructureSettings,
) -> Vec<ide_core::settings::ProjectLibrary> {
    let mut libraries = ps.libraries.clone();
    if libraries.is_empty() && !ide_core::settings::jar_files(&root.join("lib"), true).is_empty() {
        libraries.push(ide_core::settings::ProjectLibrary {
            name: "lib".into(),
            classes: vec!["lib/**/*.jar".into()],
            ..Default::default()
        });
    }
    libraries
}

/// The source and test folders of a project without a build tool that marks none: the ones jdtls
/// gets (`src` with `test` / `tests` beside it, or `src/{main,test}/java`).
pub(crate) fn unmanaged_roots(
    root: &Path,
    ps: &ide_core::settings::ProjectStructureSettings,
    roots: &mut compile::StructureRoots,
) {
    if !roots.sources.is_empty() || !roots.tests.is_empty() {
        return;
    }
    for path in ide_workspace::roots::unmanaged_java_source_paths(root, root, ps).unwrap_or_default() {
        let list = if matches!(path.as_str(), "test" | "tests" | "src/test/java") {
            &mut roots.tests
        } else {
            &mut roots.sources
        };
        list.push(root.join(path));
    }
}

/// Picks the `java` launcher and how to shorten its command line, and explains likely
/// causes of compile errors.
fn finish_launch(
    info: &mut JavaLaunchInfo,
    root: &Path,
    module: &Path,
    settings: &Settings,
    model: &BuildModel,
    data_dir: &Path,
) {
    // The module/project JDK, else the JDK the Java language server builds the module with, else one
    // matching its Java version.
    let project_jdk = ide_sdk::apply::module_jdk(root, module, settings);
    // The build model's level includes what the module inherits from its parent POMs.
    let release = || {
        model
            .maven
            .as_ref()
            .and_then(|m| m.projects.iter().find(|p| root.join(&p.dir) == module))
            .and_then(|p| p.java_version)
            .or_else(|| ide_sdk::java::project_java_version(module))
    };
    let java = match project_jdk {
        Some(j) => Some(ide_sdk::java::java_executable(&j.home)),
        None => {
            let release = release();
            let server = info.java_home.as_deref().and_then(|home| server_java(home, release));
            match server {
                Some(java) => Some(java),
                None => {
                    let jdks = ide_sdk::java::installed_jdks();
                    info.hints.extend(ide_sdk::java::missing_jdk_message(&jdks, release));
                    ide_sdk::java::pick_jdk(&jdks, release).map(|j| ide_sdk::java::java_executable(&j.home))
                }
            }
        }
    };
    info.java_exec = Some(java.map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| "java".to_owned()));
    let exec = PathBuf::from(info.java_exec.as_deref().unwrap_or("java"));
    let shorten = ide_run::java_cmdline::shortening_for(&exec, &info.class_paths, &info.module_paths, cfg!(windows));
    info.shorten_command_line = Some(shorten.as_str().to_owned());
    if info.error_count > 0 {
        let own = ide_sdk::lombok::agent_in_args(settings.languages.java.jdtls_vm_args.split_whitespace());
        let managed = ide_tools::managed_bundle(data_dir, "lombok");
        let repo = ide_sdk::apply::maven_local_repository(root, settings);
        // Detection may read the project's sources.
        let lombok = ide_sdk::lombok::lombok_agent(root, own, managed, repo);
        info.hints.extend(lombok.problem());
    }
}

/// The `java` of the JDK a Java language server reports, when it can run classes compiled for
/// `release`: that JDK is the one the server runs on or defaults to, not necessarily one the
/// module's bytecode loads on. A home whose version is unknown is used only when `release` is too.
fn server_java(home: &Path, release: Option<u32>) -> Option<PathBuf> {
    match ide_sdk::java::jdk_at(home) {
        Some(jdk) if release.is_none_or(|release| jdk.major >= release) => {
            Some(ide_sdk::java::java_executable(&jdk.home))
        }
        Some(_) => None,
        None => Some(ide_sdk::java::java_executable(home)).filter(|java| release.is_none() && java.is_file()),
    }
}

/// With Settings › Maven › Delegate IDE build/run actions to Maven, javac's verdict replaces
/// JDT's. Classes JDT wrote for sources with errors look up to date to Maven's incremental
/// compiler, so a launch JDT reports errors for recompiles everything.
fn rebuild_on_jdt_errors(policy: BuildPolicy, prefer_maven: bool, jdt_errors: u32) -> bool {
    prefer_maven && jdt_errors > 0 && matches!(policy, BuildPolicy::Automatic | BuildPolicy::Make)
}

fn apply_external_build_result(info: &mut JavaLaunchInfo, failure: Option<String>, authoritative: bool) {
    info.build = Some(if let Some(failure) = failure {
        info.hints.push(failure);
        JavaBuildStatus::Failed
    } else if authoritative {
        // A clean rebuild or a fingerprint-verified snapshot is authoritative. JDT diagnostics
        // may describe an older output or its own classpath, so they must not mark this launch
        // as failed after Maven has produced usable classes.
        info.errors.clear();
        info.error_count = 0;
        JavaBuildStatus::Succeeded
    } else if info.error_count > 0 {
        // Incremental Maven compilation can accept error-stub classes written by JDT.
        JavaBuildStatus::WithErrors
    } else {
        JavaBuildStatus::Succeeded
    });
}

/// A classpath entry as a comparable key. Entries come from JDT LS and from our own
/// build model, which spell one directory differently on Windows (`\\?\` prefix,
/// `/` or `\\`, drive-letter case); compared as text, a module output stayed on the
/// classpath next to its launch snapshot and every resource was found twice.
fn entry_key(path: &str, windows: bool) -> String {
    let path = match path.strip_prefix(r"\\?\UNC\") {
        Some(share) => format!(r"\\{share}"),
        None => path.strip_prefix(r"\\?\").unwrap_or(path).to_owned(),
    };
    let mut key = if windows { path.replace('\\', "/") } else { path };
    while key.len() > 1 && key.ends_with('/') {
        key.pop();
    }
    if windows { key.to_lowercase() } else { key }
}

fn apply_maven_system_classpath(info: &mut JavaLaunchInfo, root: &Path, model: &BuildModel, module: &Path) {
    for path in compile::maven_system_classpath(root, model, module) {
        let path = path.to_string_lossy();
        if !info.class_paths.iter().chain(&info.module_paths).any(|entry| same_entry(entry, &path, cfg!(windows))) {
            info.class_paths.push(path.into_owned());
        }
    }
}

fn apply_library_classpath(
    info: &mut JavaLaunchInfo,
    root: &std::path::Path,
    libraries: &[ide_core::settings::ProjectLibrary],
    test: bool,
) {
    use ide_core::settings::DependencyScope;
    let entries: Vec<_> = libraries
        .iter()
        .flat_map(|lib| {
            let allowed = match lib.scope {
                DependencyScope::Compile | DependencyScope::Runtime => true,
                DependencyScope::Test | DependencyScope::Provided => test,
            };
            lib.classes.iter().flat_map(move |entry| {
                ide_sdk::libraries::library_class_paths(root, entry)
                    .into_iter()
                    .map(move |p| (p.to_string_lossy().into_owned(), allowed))
            })
        })
        .collect();
    // JDT may already have returned these archives on either classpath.
    for paths in [&mut info.class_paths, &mut info.module_paths] {
        paths.retain(|path| {
            let matching: Vec<_> = entries.iter().filter(|(entry, _)| same_entry(path, entry, cfg!(windows))).collect();
            matching.is_empty() || matching.iter().any(|(_, allowed)| *allowed)
        });
    }
    for (entry, allowed) in entries {
        if allowed
            && !info.class_paths.iter().chain(&info.module_paths).any(|path| same_entry(path, &entry, cfg!(windows)))
        {
            info.class_paths.push(entry);
        }
    }
}

/// Whether a launch should be built by the project's build system instead of jdtls.
/// The launches waiting for their build that join this launch's Maven run, each with
/// whether its JDT errors call for a clean rebuild (as its own launch would decide).
async fn build_members(
    project: &std::sync::Arc<crate::Project>,
    scope: &std::sync::Arc<workspace::Scope>,
    model: &std::sync::Arc<BuildModel>,
    module: &Path,
    test: bool,
    waiting: &cache::WaitingGuard,
    cancel: &CancellationToken,
) -> IdeResult<Vec<cache::Member>> {
    let others: Vec<_> = waiting.others().into_iter().filter(|o| project.lsp.java_served_by_jdtls(&o.module)).collect();
    if others.is_empty() {
        return Ok(Vec::new());
    }
    let prefer_maven = scope.settings.languages.java.maven.delegate_build;
    let joining = {
        let (scope, model, module) = (scope.clone(), model.clone(), module.to_path_buf());
        tokio::task::spawn_blocking(move || {
            joining_launches(&scope.root, &scope.cache, &model, &module, test, others, prefer_maven)
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
    };
    let mut members = Vec::new();
    for launch in joining {
        // The build lock is held: the member's own launch reads the same diagnostics afterwards.
        let errors = match project.lsp.java_launch(&launch.module, test, false, false, true, cancel).await {
            Ok(info) => info.error_count,
            Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
            Err(e) => {
                tracing::debug!(module = %launch.module.display(), "Not joining the launch build: {e}");
                continue;
            }
        };
        members.push(cache::Member {
            module: launch.module.clone(),
            rebuild_on_jdt_errors: rebuild_on_jdt_errors(launch.policy, prefer_maven, errors),
            events: launch.events.clone(),
        });
    }
    Ok(members)
}

/// Waiting launches that can share the Maven build of the launch of `module`: an
/// incremental build (Rebuild and "no error check" launches keep their own) of the same
/// scope, of another module of the same Maven reactor, delegated to Maven as this one is.
fn joining_launches(
    root: &Path,
    cache_dir: &Path,
    model: &BuildModel,
    module: &Path,
    test: bool,
    others: Vec<std::sync::Arc<cache::WaitingLaunch>>,
    prefer_maven: bool,
) -> Vec<std::sync::Arc<cache::WaitingLaunch>> {
    let Some(reactor) = compile::launch_reactor(root, model, module) else { return Vec::new() };
    let mut seen = std::collections::HashSet::from([module.to_path_buf()]);
    others
        .into_iter()
        .filter(|o| {
            let is_maven = is_maven_module(root, model, &o.module);
            o.test == test
                && matches!(o.policy, BuildPolicy::Automatic | BuildPolicy::Make)
                && compile::launch_reactor(root, model, &o.module).as_ref() == Some(&reactor)
                && seen.insert(o.module.clone())
                && delegates_to_external_build(
                    is_maven,
                    o.policy,
                    compile::launch_has_non_java_sources(root, model, &o.module, test),
                    is_maven && cache::needs_cleanup(root, cache_dir, model, &o.module, test),
                    prefer_maven,
                )
        })
        .collect()
}

/// A Rebuild has to clean the output; jdtls' full build only recompiles sources, so
/// Maven modules always delegate for it, even when every source is Java.
/// `prefer_maven` is Settings › Maven › Delegate IDE build/run actions to Maven.
fn delegates_to_external_build(
    is_maven: bool,
    policy: BuildPolicy,
    non_java: bool,
    needs_cleanup: bool,
    prefer_maven: bool,
) -> bool {
    is_maven && (prefer_maven || policy == BuildPolicy::Rebuild || non_java || needs_cleanup)
}

fn same_entry(a: &str, b: &str, windows: bool) -> bool {
    a == b || entry_key(a, windows) == entry_key(b, windows)
}

/// Resolves the runtime/test classpath for a launch without jdtls (e.g. `java-analyzer` or
/// no Java language server). When `delegated_maven` is true (`delegateBuild = true` on a Maven
/// module), delegates classpath resolution to Maven itself (falling back to the language server's
/// classpath on error, matching the jdtls path) so child POM `<exclusions>` and Maven dependency
/// mediation are respected (#5586).
fn apply_without_jdtls_classpath(
    class_paths: &mut Vec<String>,
    info: &mut JavaLaunchInfo,
    from_server: Option<ide_lsp::java_project::ServerClasspath>,
    by_service: bool,
    is_maven: bool,
    delegated_maven: bool,
    probe_maven: impl FnOnce() -> IdeResult<String>,
) -> IdeResult<()> {
    match from_server {
        // The IDE's Java build gave the whole classpath; the server adds its JDK.
        Some(server) if by_service => {
            info.project_root = server.classpath.project_root;
            info.java_home = server.jdk_home.map(Into::into);
            Ok(())
        }
        None if by_service => Ok(()),
        Some(server) if delegated_maven => {
            info.project_root = server.classpath.project_root;
            info.module_paths = server.classpath.module_paths;
            info.java_home = server.jdk_home.map(Into::into);
            info.class_paths = server.classpath.class_paths;
            merge_maven_launch_classpath(class_paths, info, probe_maven(), &[])
        }
        Some(server) => {
            info.project_root = server.classpath.project_root;
            info.module_paths = server.classpath.module_paths;
            info.java_home = server.jdk_home.map(Into::into);
            append_unique_class_paths(class_paths, server.classpath.class_paths);
            Ok(())
        }
        None => {
            if !is_maven {
                return Err(IdeError::unavailable(
                    "Cannot resolve the classpath: the Java language server does not report it \
                     (java-analyzer/projectClasspath), and the module is not a Maven project",
                ));
            }
            let classpath = probe_maven()?;
            append_unique_class_paths(
                class_paths,
                std::env::split_paths(&classpath).map(|p| p.to_string_lossy().into_owned()),
            );
            Ok(())
        }
    }
}

/// Merge the Maven launch classpath without turning a recoverable probe failure into a
/// failed launch. Cancellation still propagates; ordinary failures keep jdtls' classpath
/// and leave the reason in the run console. Maven lists the module's and its reactor
/// siblings' `target/classes`; those in `snapshotted` already run from their snapshot,
/// and listing both would make every resource (MyBatis mapper XML) load twice.
fn merge_maven_launch_classpath(
    class_paths: &mut Vec<String>,
    info: &mut JavaLaunchInfo,
    classpath: IdeResult<String>,
    snapshotted: &[PathBuf],
) -> IdeResult<()> {
    match classpath {
        Ok(classpath) => {
            let snapshotted: Vec<_> = snapshotted.iter().map(|p| p.to_string_lossy()).collect();
            append_unique_class_paths(
                class_paths,
                std::env::split_paths(&classpath)
                    .map(|path| path.to_string_lossy().into_owned())
                    .filter(|path| !snapshotted.iter().any(|original| same_entry(path, original, cfg!(windows)))),
            );
            Ok(())
        }
        Err(error) if error.kind == ErrorKind::Cancelled => Err(error),
        Err(error) => {
            info.hints.push(format!(
                "Maven launch classpath resolution failed; using the Java language server classpath instead:\n{}",
                error.message
            ));
            append_unique_class_paths(class_paths, std::mem::take(&mut info.class_paths));
            Ok(())
        }
    }
}

/// Append entries without changing their precedence; `same_entry` also catches
/// Windows case-insensitive duplicates that would otherwise lengthen the command.
fn append_unique_class_paths(class_paths: &mut Vec<String>, entries: impl IntoIterator<Item = String>) {
    for entry in entries {
        if !class_paths.iter().any(|existing| same_entry(existing, &entry, cfg!(windows))) {
            class_paths.push(entry);
        }
    }
}

fn use_snapshot(info: &mut JavaLaunchInfo, built: &[PathBuf], snapshot: &std::path::Path) -> Vec<PathBuf> {
    use_snapshot_on(info, built, snapshot, cfg!(windows))
}

fn use_snapshot_on(
    info: &mut JavaLaunchInfo,
    built: &[PathBuf],
    snapshot: &std::path::Path,
    windows: bool,
) -> Vec<PathBuf> {
    let mut copies = Vec::new();
    for (index, source) in built.iter().enumerate() {
        let dest = snapshot.join(index.to_string());
        let original = source.to_string_lossy();
        info.class_paths.retain(|p| !same_entry(p, &original, windows));
        let mut modular = false;
        for path in &mut info.module_paths {
            if same_entry(path, &original, windows) {
                *path = dest.to_string_lossy().into_owned();
                modular = true;
            }
        }
        if !modular {
            copies.push(dest);
        }
    }
    copies
}

/// The debug adapter for the JVMs of `module`: `java-debug` inside jdtls, or `java-analyzer`
/// (`java-analyzer dap`) when jdtls doesn't serve the module and java-analyzer does.
#[command(trust = trusted)]
pub async fn java_debug_adapter(host: &Host, window: &str, module: PathBuf) -> IdeResult<String> {
    let project = host.project(window)?;
    let module = project.root.join(module);
    Ok(if project.lsp.java_debug_uses_analyzer(&module).await? {
        ide_dap::adapter::JAVA_ANALYZER
    } else {
        "java-debug"
    }
    .to_owned())
}

/// Port of java-debug's DAP server inside the jdtls serving `module` (started on demand).
#[command(trust = trusted)]
pub async fn java_debug_server(host: &Host, window: &str, module: PathBuf) -> IdeResult<u16> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let module = project.root.join(module);
    project.lsp.java_debug_server(&module).await
}

/// The name jdtls imported `module`'s Java project under, from java-debug's main-class resolution
/// (`main_class` picks among several); `None` when it found no main class to tell.
#[command(trust = trusted)]
pub async fn java_project_name(
    host: &Host,
    window: &str,
    module: PathBuf,
    main_class: Option<String>,
) -> IdeResult<Option<String>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let module = project.root.join(module);
    project.lsp.java_project_name(&module, main_class.as_deref()).await
}

/// Incremental build of the jdtls workspace serving `module` (e.g. before HotSwap).
#[command(trust = trusted)]
pub async fn java_build_workspace(
    host: &Host,
    window: &str,
    module: PathBuf,
    request: Option<RequestId>,
) -> IdeResult<ide_lsp::jdtls::JavaBuildStatus> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let module = project.root.join(module);
    // HotSwap may cancel the compile (the request id is allocated by the caller).
    let cancel = request.map_or_else(CancellationToken::new, |id| host.begin_request(id));
    let result = project.lsp.java_build(&module, false, &cancel).await;
    if let Some(id) = request {
        host.end_request(id);
    }
    super::build::refresh_changed_classes(&project.lsp, &project.documents, Default::default()).await;
    result
}

/// How to start a JShell console: see [`java_jshell`].
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JshellLaunch {
    pub program: String,
    /// The `--class-path` value; empty when no entry exists.
    pub class_path: String,
}

/// The `jshell` of the JDK whose launcher is `java` and its `--class-path` for the resolved
/// `class_paths`, or `None` when that JDK has none (JDK 8, a JRE).
#[command(trust = trusted)]
pub async fn java_jshell(
    host: &Host,
    window: &str,
    java: PathBuf,
    class_paths: Vec<String>,
) -> IdeResult<Option<JshellLaunch>> {
    host.require_trust(window)?;
    host.blocking(move || {
        let temp_dir = ide_run::java_cmdline::default_temp_dir()?;
        Ok(jshell_launch(&java, class_paths, cfg!(windows), &temp_dir)?)
    })
    .await
}

fn jshell_launch(
    java: &Path,
    mut class_paths: Vec<String>,
    windows: bool,
    temp_dir: &Path,
) -> std::io::Result<Option<JshellLaunch>> {
    let program = java.with_file_name(format!("jshell{}", std::env::consts::EXE_SUFFIX));
    if !java.is_absolute() || !program.is_file() {
        return Ok(None);
    }
    // Unlike `java`, jshell exits when an entry doesn't exist or is a file not named `*.jar`.
    class_paths.retain(|entry| {
        let path = Path::new(entry);
        path.is_dir() || (entry.ends_with(".jar") && path.is_file())
    });
    // jshell reads no `@argfile`, which leaves the pathing jar.
    let class_path = if ide_run::java_cmdline::classpath_too_long(&program, &class_paths, &[], 0, windows) {
        let jar = ide_run::java_cmdline::pathing_jar(&class_paths, Path::new(""), windows, temp_dir)?;
        jar.to_string_lossy().into_owned()
    } else {
        class_paths.join(if windows { ";" } else { ":" })
    };
    Ok(Some(JshellLaunch { program: program.to_string_lossy().into_owned(), class_path }))
}

/// What [`java_javadoc`] documents and where to.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JavadocRequest {
    /// The module, as `java_resolve_launch` took it, and what it resolved.
    pub module: PathBuf,
    pub test: bool,
    pub java: PathBuf,
    pub class_paths: Vec<String>,
    pub module_paths: Vec<String>,
    /// The module's source folders, and the folders inside them to leave out, unless its build tells.
    pub source_roots: Vec<PathBuf>,
    pub excluded: Vec<PathBuf>,
    /// Absolute, relative to the project, or in the home folder (`~/…`).
    pub output: PathBuf,
    /// More `javadoc` options.
    pub args: Vec<String>,
}

/// How to run `javadoc`: see [`java_javadoc`].
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JavadocLaunch {
    pub program: String,
    pub args: Vec<String>,
    /// Java files to document; nothing is prepared when there are none.
    pub sources: u32,
    /// The start page of the documentation.
    pub index: IpcPath,
}

/// The `javadoc` of the JDK whose launcher is `java` with an `@argfile` naming the module's sources
/// and classpath, or `None` when that Java has no `javadoc` (a JRE). Gradle may run to tell them;
/// cancellable with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn java_javadoc(
    host: &Host,
    window: &str,
    options: JavadocRequest,
    request: RequestId,
) -> IdeResult<Option<JavadocLaunch>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let cancel = host.begin_project_request(window, request);
    let (service, data_dir) = (host.java_build.clone(), host.local_data_dir.clone());
    let result = host
        .blocking(move || {
            let resolve = |path: &PathBuf| ide_core::project_roots::resolve(&project.root, path);
            let module = resolve(&options.module);
            let Some(program) = javadoc_program(&options.java) else { return Ok(None) };
            let scope = workspace::scope_for(&project, &module)?;
            let model = load_launch_model(&scope, false);
            let service = ServiceBuild {
                service: &service,
                data_dir: &data_dir,
                root: &scope.root,
                cache: &scope.cache,
                settings: &scope.settings,
                model: &model,
            };
            // The record is current only while the IDE's Java build is what builds the module.
            let recorded = (served_by_service(&scope.root, &model, &scope.settings, &module)
                && !compile::launch_has_non_java_sources(&scope.root, &model, &module, options.test))
            .then(|| service.with(&module, |build| build.recorded_source_sets(&module, options.test)).flatten())
            .flatten();
            let sets = match recorded {
                Some(sets) => sets,
                None => {
                    let scopes = if options.test { &[false, true][..] } else { &[false] };
                    let set = |&test| {
                        compile::gradle_source_set(&scope.root, &model, &module, test, &scope.cache, &cancel)
                    };
                    match scopes.iter().map(set).collect() {
                        Ok(sets) => sets,
                        Err(e) if e.kind == ErrorKind::Cancelled => return Err(e),
                        Err(e) => {
                            tracing::info!(module = %module.display(), "Javadoc takes the marked folders: {}", e.message);
                            Vec::new()
                        }
                    }
                }
            };
            let mut sources = JavadocSources::of(&sets, &cancel)?;
            if sources.files.is_empty() {
                let mut roots: Vec<PathBuf> = options.source_roots.iter().map(resolve).collect();
                if roots.is_empty() {
                    roots.push(module.join("src"));
                }
                sources.find(roots, &options.excluded.iter().map(resolve).collect::<Vec<_>>(), &cancel)?;
            }
            if sources.encoding.is_none() {
                sources.encoding = sources.files.first().map(|file| source_encoding(&project.documents, file));
            }
            let options =
                JavadocRequest { output: super::coverage::output_dir(&project.root, &options.output)?, ..options };
            let mut launch = javadoc_launch(&program, options, sources, &ide_run::java_cmdline::default_temp_dir()?)?;
            if launch.sources > 0 {
                let output = launch.index.parent().unwrap_or(&launch.index);
                launch.index = super::coverage::browsable(&project.root, output)?.join("index.html").into();
            }
            Ok(Some(launch))
        })
        .await;
    host.end_request(request);
    result
}

fn javadoc_program(java: &Path) -> Option<PathBuf> {
    let program = java.with_file_name(format!("javadoc{}", std::env::consts::EXE_SUFFIX));
    (java.is_absolute() && program.is_file()).then_some(program)
}

/// The Java files of a module and what its compiler needs to read them.
#[derive(Default)]
struct JavadocSources {
    files: Vec<PathBuf>,
    roots: Vec<PathBuf>,
    /// The compile classpath. A launch leaves out what only the compiler needs, such as Gradle's
    /// `compileOnly`; the sources import it, and `javadoc` writes nothing when an import can't be resolved.
    class_paths: Vec<String>,
    encoding: Option<String>,
}

impl JavadocSources {
    fn of(sets: &[SourceSet], cancel: &CancellationToken) -> IdeResult<Self> {
        let mut out = Self::default();
        for set in sets {
            out.files.extend(java_sources(set, cancel)?);
            out.roots.extend(set.source_roots.iter().filter(|r| r.is_dir()).cloned());
            append_unique_class_paths(
                &mut out.class_paths,
                set.classpath.iter().map(|p| p.to_string_lossy().into_owned()),
            );
            out.encoding = out.encoding.or_else(|| set.compiler.as_ref()?.encoding.clone());
        }
        // Gradle's test source set repeats the main folders.
        for paths in [&mut out.files, &mut out.roots] {
            paths.sort();
            paths.dedup();
        }
        Ok(out)
    }

    /// Takes the files under `roots`, except those of the `excluded` folders nested in them.
    fn find(&mut self, roots: Vec<PathBuf>, excluded: &[PathBuf], cancel: &CancellationToken) -> IdeResult<()> {
        let found = Self::of(&[SourceSet { source_roots: roots, ..Default::default() }], cancel)?;
        let depth = |file: &Path, dirs: &[PathBuf]| {
            dirs.iter().filter(|d| file.starts_with(d)).map(|d| d.components().count()).max()
        };
        self.files = found.files.into_iter().filter(|f| depth(f, excluded) <= depth(f, &found.roots)).collect();
        self.roots = found.roots;
        Ok(())
    }
}

fn javadoc_launch(
    program: &Path,
    options: JavadocRequest,
    sources: JavadocSources,
    temp_dir: &Path,
) -> std::io::Result<JavadocLaunch> {
    let JavadocRequest { mut class_paths, mut module_paths, mut args, output, .. } = options;
    // Test classes are no part of the module and need libraries it doesn't read.
    if options.test {
        append_unique_class_paths(&mut class_paths, std::mem::take(&mut module_paths));
    }
    let modular = !module_paths.is_empty();
    // A module finds what it requires on the module path alone.
    let compile_paths: Vec<String> = sources.class_paths.into_iter().filter(|p| !class_paths.contains(p)).collect();
    append_unique_class_paths(if modular { &mut module_paths } else { &mut class_paths }, compile_paths);
    // The options of the argfile replace the same ones before it.
    append_unique_class_paths(&mut class_paths, take_paths(&mut args, &["-classpath", "-cp", "--class-path"]));
    append_unique_class_paths(&mut module_paths, take_paths(&mut args, &["--module-path", "-p"]));
    // `javadoc` would find the `module-info.java` there, and read no classpath for the module.
    let source_roots = sources.roots.iter().filter(|r| modular || !r.join("module-info.java").is_file());
    let mut source_paths: Vec<String> = source_roots.map(|p| p.to_string_lossy().into_owned()).collect();
    append_unique_class_paths(&mut source_paths, take_paths(&mut args, &["-sourcepath", "--source-path"]));

    let mut files = sources.files;
    if !modular {
        files.retain(|file| !file.ends_with("module-info.java"));
    }
    let mut launch = JavadocLaunch {
        program: program.to_string_lossy().into_owned(),
        args,
        sources: files.len() as u32,
        index: output.join("index.html").into(),
    };
    if files.is_empty() {
        return Ok(launch);
    }

    // JDK 8 doesn't create it.
    std::fs::create_dir_all(&output)?;
    let mut args = vec!["-d".to_owned(), output.to_string_lossy().into_owned()];
    // The built-in web server serves pages as UTF-8; `javadoc` writes them in the sources' encoding.
    let encoding = sources.encoding.as_deref().unwrap_or("UTF-8");
    for (option, value) in [("-encoding", encoding), ("-docencoding", "UTF-8"), ("-charset", "UTF-8")] {
        if !launch.args.iter().any(|a| a == option) {
            args.extend([option.to_owned(), value.to_owned()]);
        }
    }
    let separator = if cfg!(windows) { ";" } else { ":" };
    for (option, paths) in
        [("-classpath", &class_paths), ("--module-path", &module_paths), ("-sourcepath", &source_paths)]
    {
        if !paths.is_empty() {
            args.extend([option.to_owned(), paths.join(separator)]);
        }
    }
    args.extend(files.iter().map(|p| p.to_string_lossy().into_owned()));
    let text = ide_run::java_cmdline::argfile_text(&args);
    // Before JDK 18 the argfile is read in the platform's charset.
    if !text.is_ascii() {
        launch.args.insert(0, "-J-Dfile.encoding=UTF-8".to_owned());
    }
    let file = ide_run::java_cmdline::write_argfile(&text, temp_dir)?;
    launch.args.push(format!("@{}", file.display()));
    Ok(launch)
}

/// Removes the path option called one of `names` from `args`: its entries.
fn take_paths(args: &mut Vec<String>, names: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let joined = args[i].split_once('=').filter(|(name, _)| name.starts_with("--") && names.contains(name));
        let value = if let Some((_, value)) = joined {
            let value = value.to_owned();
            args.remove(i);
            value
        } else if names.contains(&args[i].as_str()) && i + 1 < args.len() {
            args.drain(i..i + 2).nth(1).unwrap_or_default()
        } else {
            i += 1;
            continue;
        };
        out.extend(std::env::split_paths(&value).map(|p| p.to_string_lossy().into_owned()));
    }
    out
}

/// The JVM of OpenIDEA's JUnit runner for the module at `module`, given its resolved test classpath:
/// the classpath with the runner and `junit-platform-launcher` of the engine's version (unless the
/// classpath has one, or has JUnit 4 or TestNG alone; from the engine's repository, else downloaded once from
/// Maven Central unless only the configured package registries are allowed), and,
/// for a Maven module, what its Surefire configuration gives the forked test JVM.
#[command(trust = trusted)]
pub async fn java_junit_runner(
    host: &Host,
    window: &str,
    module: PathBuf,
    class_paths: Vec<String>,
) -> IdeResult<JunitLaunch> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let module = ide_core::project_roots::resolve(&project.root, &module);
    let data_dir = host.local_data_dir.clone();
    let registries_only = host.configured_registries_only();
    tokio::task::spawn_blocking(move || {
        let scope = workspace::scope_for(&project, &module)?;
        let model = load_launch_model(&scope, false);
        let surefire = model
            .maven
            .as_ref()
            .and_then(|maven| {
                ide_build::surefire::surefire_config(
                    &scope.root,
                    &scope.cache,
                    maven,
                    &module,
                    ide_sdk::apply::maven_local_repository(&scope.root, &scope.settings).as_deref(),
                )
            })
            .unwrap_or_default();
        let runner = ide_sdk::java::junit_runner_jar(&data_dir)
            .ok_or_else(|| IdeError::internal("Cannot install the JUnit runner"))?;
        let launcher = match ide_sdk::java::junit_launcher(&class_paths) {
            ide_sdk::java::JunitLauncher::OnClasspath
            | ide_sdk::java::JunitLauncher::Junit4
            | ide_sdk::java::JunitLauncher::Testng => None,
            ide_sdk::java::JunitLauncher::Found(path) => Some(path),
            ide_sdk::java::JunitLauncher::Missing(version) => {
                Some(download_junit_launcher(&data_dir, &version, registries_only)?)
            }
            ide_sdk::java::JunitLauncher::NoPlatform => {
                return Err(IdeError::unavailable(
                    "Neither JUnit 5 (junit-platform-engine), JUnit 4 nor TestNG is on the test classpath. Add the jars \
                     to the project's lib folder or its Project Structure libraries; a Maven module can also set \
                     Settings › Build Tools › Maven › Run tests using to Maven.",
                ));
            }
        };
        Ok(junit_launch(&module, class_paths, surefire, [Some(runner), launcher].into_iter().flatten()))
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

/// The test JVM of OpenIDEA's JUnit runner.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JunitLaunch {
    pub class_paths: Vec<String>,
    /// Surefire's `argLine`, then its system properties as `-Dkey=value`.
    pub vm_args: Vec<String>,
    pub env: std::collections::BTreeMap<String, String>,
    pub working_directory: Option<String>,
    /// The Surefire settings that were applied (`argLine`, `systemPropertyVariables`…), for the console.
    pub surefire: Vec<String>,
}

fn junit_launch(
    module: &Path,
    class_paths: Vec<String>,
    surefire: ide_build::surefire::SurefireConfig,
    runner: impl Iterator<Item = PathBuf>,
) -> JunitLaunch {
    let mut applied = Vec::new();
    let mut note = |used: bool, name: &str| {
        if used {
            applied.push(name.to_owned());
        }
    };
    note(!surefire.arg_line.is_empty(), "argLine");
    note(!surefire.system_properties.is_empty(), "systemPropertyVariables");
    note(!surefire.environment.is_empty(), "environmentVariables");
    note(surefire.working_directory.is_some(), "workingDirectory");
    note(!surefire.additional_classpath.is_empty(), "additionalClasspathElements");
    note(!surefire.classpath_excludes.is_empty(), "classpathDependencyExcludes");
    // `group:artifact` in a Maven repository (`g/r/p/artifact/…`) or the Gradle cache (`g.r.p/artifact/…`).
    let excluded = |path: &str| {
        let path = path.replace('\\', "/");
        surefire.classpath_excludes.iter().any(|e| {
            e.split_once(':').is_some_and(|(group, artifact)| {
                path.contains(&format!("/{}/{artifact}/", group.replace('.', "/")))
                    || path.contains(&format!("/{group}/{artifact}/"))
            })
        })
    };
    let mut class_paths: Vec<String> = class_paths.into_iter().filter(|p| !excluded(p)).collect();
    class_paths.extend(surefire.additional_classpath);
    class_paths.extend(runner.map(|p| p.to_string_lossy().into_owned()));
    let mut vm_args = surefire.arg_line;
    vm_args.extend(surefire.system_properties.into_iter().map(|(k, v)| format!("-D{k}={v}")));
    JunitLaunch {
        class_paths,
        vm_args,
        env: surefire.environment,
        working_directory: surefire.working_directory.map(|d| module.join(d).to_string_lossy().into_owned()),
        surefire: applied,
    }
}

/// The launcher jar downloaded once from Maven Central; with only the configured package
/// registries allowed (Settings › Tools › Download Mirrors), only one downloaded before.
fn download_junit_launcher(data_dir: &Path, version: &str, registries_only: bool) -> IdeResult<PathBuf> {
    if version.is_empty() || !version.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
        return Err(IdeError::invalid(format!("Unexpected JUnit Platform version '{version}'")));
    }
    let name = format!("junit-platform-launcher-{version}.jar");
    let dest = data_dir.join("junit").join(&name);
    if dest.is_file() {
        return Ok(dest);
    }
    if registries_only {
        return Err(IdeError::unavailable(format!(
            "{name} is not on the test classpath, and Settings › Tools › Download Mirrors allows only the \
             configured package registries, so it is not downloaded from Maven Central. Add \
             org.junit.platform:junit-platform-launcher to the test dependencies, or set Settings › Build Tools › \
             Maven › Run tests using to Maven."
        )));
    }
    std::fs::create_dir_all(dest.parent().expect("has a parent"))?;
    let url = format!("https://repo1.maven.org/maven2/org/junit/platform/junit-platform-launcher/{version}/{name}");
    let partial = dest.with_extension("jar.part");
    // ponytail: unverified like the Lombok download (Central publishes SHA-1 only); HTTPS from Central.
    let fetched = ide_tools::Http::new(&ide_core::tool_path::search_path())
        .map(ide_tools::Http::https_only)
        .and_then(|http| http.download(&url, &partial, None, &CancellationToken::new(), &|_| {}))
        .and_then(|()| Ok(std::fs::rename(&partial, &dest)?));
    fetched.map(|()| dest).map_err(|e| {
        IdeError::unavailable(format!(
            "Cannot download {name} from Maven Central ({}). Add org.junit.platform:junit-platform-launcher to the \
             test dependencies, or set Settings › Build Tools › Maven › Run tests using to Maven.",
            e.message
        ))
    })
}

/// An annotation processor's error for writing a file this build already wrote (JDT's
/// `IdeFilerImpl`: "Source file already created", javac's Filer: "Attempt to recreate a file").
fn processor_recreated_a_file(message: &str) -> bool {
    message.contains("FilerException")
        && (message.contains("Source file already created") || message.contains("Attempt to recreate a file"))
}

fn drop_processor_recreate_errors(info: &mut JavaLaunchInfo) {
    let before = info.errors.len();
    info.errors.retain(|e| !processor_recreated_a_file(&e.message));
    info.error_count = info.error_count.saturating_sub((before - info.errors.len()) as u32);
}

#[cfg(test)]
mod tests {
    #[test]
    fn jshell_gets_only_the_entries_it_accepts() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("jdk/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let java = bin.join(format!("java{}", std::env::consts::EXE_SUFFIX));
        let at = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
        let launch = |java: &Path, entries: &[&str], windows: bool| {
            jshell_launch(java, entries.iter().map(|e| at(e)).collect(), windows, &dir.path().join("tmp")).unwrap()
        };
        assert_eq!(launch(&java, &[], false), None, "JDK 8 has no jshell");
        assert_eq!(launch(Path::new("java"), &[], false), None, "no JDK was found");

        let jshell = bin.join(format!("jshell{}", std::env::consts::EXE_SUFFIX));
        std::fs::write(&jshell, "").unwrap();
        std::fs::create_dir(dir.path().join("classes")).unwrap();
        for file in ["a.jar", "native.zip"] {
            std::fs::write(dir.path().join(file), "").unwrap();
        }
        let found = launch(&java, &["classes", "a.jar", "native.zip", "gone.jar", "gone"], false).unwrap();
        assert_eq!(Path::new(&found.program), jshell);
        assert_eq!(found.class_path, format!("{}:{}", at("classes"), at("a.jar")));
        assert_eq!(launch(&java, &["gone"], false).unwrap().class_path, "");

        // Too long for a Windows command line.
        let long = vec!["a.jar"; 40_000 / at("a.jar").len()];
        let jar = launch(&java, &long, true).unwrap().class_path;
        assert!(jar.ends_with(".jar") && Path::new(&jar).is_file(), "{jar}");
    }

    #[test]
    fn load_launch_model_carries_synced_maven_offline_and_profiles() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        let cache = root.join("cache");
        std::fs::write(root.join("pom.xml"), "<project><artifactId>app</artifactId></project>").unwrap();
        ide_build::save_maven_offline(&cache, true).unwrap();
        ide_build::save_maven_profiles(&cache, &["local".into()]).unwrap();
        let scope = workspace::Scope::alone(root, cache, ide_core::settings::Settings::default());

        let model = load_launch_model(&scope, false);
        let opts = &model.maven.as_ref().unwrap().projects[0].options;
        assert!(opts.iter().any(|a| a == "-o"), "{opts:?}");
        assert!(opts.iter().any(|a| a == "-Plocal"), "{opts:?}");
        assert!(load_launch_model(&scope, true).maven.is_none());
    }

    /// A module with sources in `<dir>/src`, and the request to document it into `<dir>/docs/api`.
    fn javadoc_module(dir: &Path) -> (JavadocRequest, JavadocSources) {
        for file in ["src/module-info.java", "src/a/A.java", "src/a/a.txt", "src/gen/G.java", "src/gen/in/I.java"] {
            let path = dir.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        let mut sources = JavadocSources { encoding: Some("GBK".into()), ..Default::default() };
        let roots = vec![dir.join("src"), dir.join("src/gen/in")];
        sources.find(roots, &[dir.join("src/gen")], &CancellationToken::new()).unwrap();
        let options =
            JavadocRequest { output: dir.join("docs/api"), args: vec!["-protected".into()], ..Default::default() };
        (options, sources)
    }

    /// [`javadoc_launch`] and the arguments it put into the argfile.
    fn prepare_javadoc(options: JavadocRequest, sources: JavadocSources, dir: &Path) -> (JavadocLaunch, Vec<String>) {
        let launch = javadoc_launch(Path::new("javadoc"), options, sources, &dir.join("tmp")).unwrap();
        let file = launch.args.last().unwrap().strip_prefix('@').unwrap();
        let text = std::fs::read_to_string(file).unwrap();
        let args = text.lines().map(|l| l.trim_matches('"').replace("\\\\", "\\")).collect();
        (launch, args)
    }

    /// The value of `option` among `args`.
    fn value_of<'a>(args: &'a [String], option: &str) -> Option<&'a str> {
        Some(&args[args.iter().position(|a| a == option)? + 1])
    }

    fn joined(paths: &[&str]) -> String {
        paths.join(if cfg!(windows) { ";" } else { ":" })
    }

    #[test]
    fn javadoc_documents_the_modules_sources_with_its_compile_classpath() {
        let dir = tempfile::tempdir().unwrap();
        let dir = ide_core::canonicalize(dir.path()).unwrap();
        let at = |name: &str| dir.join(name).to_string_lossy().into_owned();
        let (options, mut sources) = javadoc_module(&dir);
        sources.class_paths = vec!["run.jar".into(), "compile-only.jar".into()];
        let options = JavadocRequest { class_paths: vec!["classes".into(), "run.jar".into()], ..options };
        let (launch, args) = prepare_javadoc(options, sources, &dir);
        assert_eq!((launch.sources, launch.args.len()), (2, 2));
        assert_eq!(launch.args[0], "-protected");
        assert_eq!(launch.index, dir.join("docs/api").join("index.html"));
        assert!(dir.join("docs/api").is_dir());
        let class_path = joined(&["classes", "run.jar", "compile-only.jar"]);
        // The files the walk finds have the platform's separators.
        let found = |name: &str| at(name).replace('/', std::path::MAIN_SEPARATOR_STR);
        let expected = [
            ["-d", &at("docs/api")],
            ["-encoding", "GBK"],
            ["-docencoding", "UTF-8"],
            ["-charset", "UTF-8"],
            ["-classpath", &class_path],
            // Without `module-info.java` and its folder: the module has no module path.
            ["-sourcepath", &at("src/gen/in")],
            [&found("src/a/A.java"), &found("src/gen/in/I.java")],
        ];
        assert_eq!(args, expected.concat());
    }

    #[test]
    fn javadoc_keeps_the_options_the_user_typed() {
        let dir = tempfile::tempdir().unwrap();
        let (options, sources) = javadoc_module(dir.path());
        let typed = ["-encoding", "UTF-8", "-cp", "mine.jar", "--module-path=mods", "-quiet", "-classpath"];
        let options =
            JavadocRequest { class_paths: vec!["classes".into()], args: typed.map(String::from).to_vec(), ..options };
        let (launch, args) = prepare_javadoc(options, sources, dir.path());
        assert_eq!(launch.args[..4], ["-encoding", "UTF-8", "-quiet", "-classpath"]);
        assert_eq!(value_of(&args, "-encoding"), None);
        assert_eq!(value_of(&args, "-classpath"), Some(&*joined(&["classes", "mine.jar"])));
        assert_eq!(value_of(&args, "--module-path"), Some("mods"));
    }

    #[test]
    fn javadoc_reads_a_java_module_unless_its_tests_are_documented() {
        let dir = tempfile::tempdir().unwrap();
        let module_info = |args: &[String]| args.iter().any(|a| a.ends_with("module-info.java"));
        let request = || {
            let (options, mut sources) = javadoc_module(dir.path());
            sources.class_paths = vec!["classes".into(), "static.jar".into(), "junit.jar".into()];
            let (class_paths, module_paths) = (vec!["junit.jar".into()], vec!["classes".into()]);
            (JavadocRequest { class_paths, module_paths, ..options }, sources)
        };
        let (options, sources) = request();
        let (_, args) = prepare_javadoc(options, sources, dir.path());
        assert!(module_info(&args));
        assert_eq!(value_of(&args, "-classpath"), Some("junit.jar"));
        assert_eq!(value_of(&args, "--module-path"), Some(&*joined(&["classes", "static.jar"])));
        let roots = ["src", "src/gen/in"].map(|r| dir.path().join(r).to_string_lossy().into_owned());
        assert_eq!(value_of(&args, "-sourcepath"), Some(&*joined(&[&roots[0], &roots[1]])));

        let (options, sources) = request();
        let (_, args) = prepare_javadoc(JavadocRequest { test: true, ..options }, sources, dir.path());
        assert!(!module_info(&args));
        assert_eq!(value_of(&args, "-classpath"), Some(&*joined(&["junit.jar", "classes", "static.jar"])));
        assert_eq!(value_of(&args, "--module-path"), None);
        assert_eq!(value_of(&args, "-sourcepath"), Some(&*roots[1]));
    }

    #[test]
    fn javadoc_takes_the_source_sets_of_the_build() {
        let dir = tempfile::tempdir().unwrap();
        let dir = ide_core::canonicalize(dir.path()).unwrap();
        javadoc_module(&dir);
        let set = |classpath: &str, encoding: Option<&str>| SourceSet {
            source_roots: vec![dir.join("src"), dir.join("gone")],
            classpath: vec![classpath.into()],
            compiler: Some(ide_build::jbuild::CompilerConfig {
                encoding: encoding.map(Into::into),
                excludes: vec!["gen/**".into(), "module-info.java".into()],
                ..Default::default()
            }),
            ..Default::default()
        };
        let sets = [set("main.jar", None), set("test.jar", Some("ISO-8859-1"))];
        let sources = JavadocSources::of(&sets, &CancellationToken::new()).unwrap();
        assert_eq!(sources.files, [dir.join("src/a/A.java")]);
        assert_eq!(sources.roots, [dir.join("src")]);
        assert_eq!(sources.class_paths, ["main.jar", "test.jar"]);
        assert_eq!(sources.encoding.as_deref(), Some("ISO-8859-1"));
    }

    #[test]
    fn javadoc_needs_a_jdk_and_sources() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("jdk/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let program = bin.join(format!("javadoc{}", std::env::consts::EXE_SUFFIX));
        assert_eq!(javadoc_program(&bin.join("java")), None, "a JRE has no javadoc");
        std::fs::write(&program, "").unwrap();
        assert_eq!(javadoc_program(&bin.join("java")), Some(program));
        assert_eq!(javadoc_program(Path::new("java")), None, "no JDK was found");

        let options = JavadocRequest { output: dir.path().join("docs"), ..Default::default() };
        let launch = javadoc_launch(Path::new("javadoc"), options, JavadocSources::default(), dir.path()).unwrap();
        assert_eq!(launch.sources, 0);
        assert!(!dir.path().join("docs").exists());
    }

    #[test]
    fn javadoc_reads_an_argfile_with_other_than_ascii_paths_as_utf_8() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path().join("é");
        let (options, sources) = javadoc_module(&dir);
        let (launch, _) = prepare_javadoc(options, sources, &dir);
        assert_eq!(launch.args[..2], ["-J-Dfile.encoding=UTF-8", "-protected"]);
    }

    #[test]
    fn library_constants_read_back_as_source() {
        use ide_build::jbuild::ConstantValue as V;
        let constants = [
            ("API_MANAGE".to_owned(), V::String("/manage/api".into())),
            ("QUOTE".to_owned(), V::String("a\"b\\c\n".into())),
            ("PORT".to_owned(), V::Integer(8080)),
            ("ON".to_owned(), V::Boolean(true)),
            ("SEP".to_owned(), V::Char('/')),
            ("RATIO".to_owned(), V::Float(0.5)),
        ];
        assert_eq!(
            super::constants_source("com.example.api.ApiConstant$Paths", &constants),
            [
                "package com.example.api;",
                "public final class Paths {",
                "  public static final String API_MANAGE = \"/manage/api\";",
                "  public static final String QUOTE = \"a\\\"b\\\\c\\n\";",
                "  public static final long PORT = 8080L;",
                "  public static final boolean ON = true;",
                "  public static final double RATIO = 0.5;",
                "}\n",
            ]
            .join("\n")
        );
    }

    #[test]
    fn a_build_left_to_the_build_tool_says_why() {
        let tmp = tempfile::tempdir().unwrap();
        let (service, settings, model) = (JavaBuildService::default(), Settings::default(), BuildModel::default());
        let build = ServiceBuild {
            service: &service,
            data_dir: tmp.path(),
            root: tmp.path(),
            cache: &tmp.path().join("cache"),
            settings: &settings,
            model: &model,
        };
        let output = std::sync::Mutex::new(String::new());
        let on_event = |event| {
            if let BuildEvent::Output { text, .. } = event {
                output.lock().unwrap().push_str(&text);
            }
        };
        let built =
            build.build(Target::Project, compile::BuildKind::Build, &CancellationToken::new(), &on_event).unwrap();
        assert!(built.is_none());
        let output = output.into_inner().unwrap();
        assert!(output.contains("so the build tool does: no Maven or Gradle build"), "{output}");
    }

    #[test]
    fn groovy_classpath_lists_each_dependency_jar_once() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            "<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>app</artifactId><version>1</version>\
             <dependencies><dependency><groupId>com.acme</groupId><artifactId>lib</artifactId><version>1.0</version></dependency></dependencies></project>",
        )
        .unwrap();
        let jar = tmp.path().join("m2/com/acme/lib/1.0/lib-1.0.jar");
        std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
        std::fs::write(&jar, b"jar").unwrap();
        let mut settings = Settings::default();
        settings.languages.java.maven.local_repository = tmp.path().join("m2").to_string_lossy().into_owned();

        let scope = workspace::Scope::alone(root.clone(), tmp.path().join("cache"), settings);
        let classpath = groovy_classpath(&scope, (&root, &globset::GlobSet::empty()));
        assert_eq!(classpath.len(), 1, "{classpath:?}");
        assert!(same_entry(&classpath[0], &jar.to_string_lossy(), cfg!(windows)), "{classpath:?}");
    }

    #[test]
    fn library_groups_skip_excluded_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for dir in ["", "scratch/clone"] {
            std::fs::create_dir_all(root.join(dir).join("node_modules/dep")).unwrap();
            std::fs::write(root.join(dir).join("package.json"), r#"{"dependencies":{"dep":"1"}}"#).unwrap();
        }
        let mut settings = Settings::default();
        settings.project_structure.excluded = vec!["scratch".into()];

        let roots: Vec<PathBuf> = library_groups(
            &root,
            &BuildModel::default(),
            &tmp.path().join("cache"),
            &settings,
            (&root, &crate::project::dir_matcher(&settings.exclude_globs())),
        )
        .into_iter()
        .flat_map(|g| g.roots)
        .map(|r| r.path.0)
        .collect();
        assert!(roots.contains(&root.join("node_modules/dep")), "{roots:?}");
        assert!(!roots.iter().any(|p| p.starts_with(root.join("scratch"))), "{roots:?}");
    }

    #[test]
    fn library_groups_match_exclude_globs_like_the_index() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        for dir in ["app/scratch", "app/nested/scratch"] {
            std::fs::create_dir_all(root.join(dir).join("node_modules/dep")).unwrap();
            std::fs::write(root.join(dir).join("package.json"), r#"{"dependencies":{"dep":"1"}}"#).unwrap();
        }
        let mut settings = Settings::default();
        settings.files.exclude = vec!["*/scratch".into()];

        // `*` stays within one folder, as in the index's matcher.
        let roots: Vec<PathBuf> = library_groups(
            &root,
            &BuildModel::default(),
            &tmp.path().join("cache"),
            &settings,
            (&root, &crate::project::dir_matcher(&settings.exclude_globs())),
        )
        .into_iter()
        .flat_map(|g| g.roots)
        .map(|r| r.path.0)
        .collect();
        assert!(roots.contains(&root.join("app/nested/scratch/node_modules/dep")), "{roots:?}");
        assert!(!roots.iter().any(|p| p.starts_with(root.join("app/scratch"))), "{roots:?}");
    }

    /// A class file `name` declaring `public static final` `fields`, each a String or an int constant.
    type Fields<'a> = &'a [(&'a str, Result<&'a str, i32>)];

    fn class_file(name: &str, fields: Fields) -> Vec<u8> {
        let mut pool: Vec<Vec<u8>> = Vec::new();
        let utf8 = |pool: &mut Vec<Vec<u8>>, s: &str| {
            pool.push([&[1u8][..], &(s.len() as u16).to_be_bytes(), s.as_bytes()].concat());
            pool.len() as u16
        };
        let this = utf8(&mut pool, name);
        pool.push([&[7u8][..], &this.to_be_bytes()].concat());
        let object = utf8(&mut pool, "java/lang/Object");
        pool.push([&[7u8][..], &object.to_be_bytes()].concat());
        let constant_value = utf8(&mut pool, "ConstantValue");
        let mut members = Vec::new();
        for (field, value) in fields {
            let descriptor = if value.is_ok() { "Ljava/lang/String;" } else { "I" };
            let (field, descriptor) = (utf8(&mut pool, field), utf8(&mut pool, descriptor));
            match value {
                Ok(text) => {
                    let text = utf8(&mut pool, text);
                    pool.push([&[8u8][..], &text.to_be_bytes()].concat());
                }
                Err(n) => pool.push([&[3u8][..], &n.to_be_bytes()].concat()),
            }
            let value = pool.len() as u16;
            members.extend(
                [
                    &0x0019u16.to_be_bytes()[..], // public static final
                    &field.to_be_bytes(),
                    &descriptor.to_be_bytes(),
                    &1u16.to_be_bytes(),
                    &constant_value.to_be_bytes(),
                    &2u32.to_be_bytes(),
                    &value.to_be_bytes(),
                ]
                .concat(),
            );
        }
        [
            &0xCAFE_BABEu32.to_be_bytes()[..],
            &[0, 0, 0, 52],
            &(pool.len() as u16 + 1).to_be_bytes(),
            &pool.concat(),
            &0x0031u16.to_be_bytes(), // public final super
            &2u16.to_be_bytes(),
            &4u16.to_be_bytes(),
            &0u16.to_be_bytes(),
            &(fields.len() as u16).to_be_bytes(),
            &members,
            &[0, 0, 0, 0],
        ]
        .concat()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn library_constants_of_member_classes() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, gradle) = (base.join("project"), base.join("gradle-home"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("build.gradle"),
            "plugins { id 'java' }\ndependencies {\n    implementation 'com.example:a-member:1.0.0'\n    implementation 'com.example:api-constants:1.0.0'\n    implementation 'com.example:later:1.0.0'\n    implementation 'com.example:last:1.0.0'\n}\n",
        )
        .unwrap();
        std::fs::create_dir_all(base.join("config")).unwrap();
        std::fs::write(
            base.join("config/settings.toml"),
            format!("[languages.java.gradle]\nuserHome = \"{}\"\n", gradle.to_string_lossy().replace('\\', "/")),
        )
        .unwrap();
        let jar = |artifact: &str, classes: &[(&str, Fields)]| {
            let dir = gradle.join(format!("caches/modules-2/files-2.1/com.example/{artifact}/1.0.0/0123abcd"));
            std::fs::create_dir_all(&dir).unwrap();
            let file = std::fs::File::create(dir.join(format!("{artifact}-1.0.0.jar"))).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            for (name, fields) in classes {
                zip.start_file(format!("{name}.class"), zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut zip, &class_file(name, fields)).unwrap();
            }
            zip.finish().unwrap();
        };
        // The library listed first has only a class named like a member of `com.Acme`.
        jar("a-member", &[("com/Acme$Paths", &[("ROOT", Ok("/member"))])]);
        jar(
            "api-constants",
            &[
                ("com/example/api/Paths", &[("ROOT", Ok("/"))]),
                ("com/example/api/Paths$V1", &[("USERS", Ok("/v1/users"))]),
                ("com/Acme/Paths", &[("ROOT", Ok("/acme"))]),
            ],
        );
        let host =
            Host::new(crate::HostConfig { local_data_dir: base.join("local"), ..crate::HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let lookup = |class: &str| java_library_constants(&host, "main", class.to_owned(), None);

        // `import com.example.api.Paths.V1;` names a member class.
        assert_eq!(
            lookup("com.example.api.Paths.V1").await.unwrap().unwrap(),
            "package com.example.api;\npublic final class V1 {\n  public static final String USERS = \"/v1/users\";\n}\n"
        );
        // A class of that name, in any library, comes first: `import com.Acme.Paths;` in package `com.Acme`.
        let acme = lookup("com.Acme.Paths").await.unwrap().unwrap();
        assert!(acme.contains("ROOT = \"/acme\""), "{acme}");

        // The lookups of one resolution list the libraries once; the next one sees a jar installed since.
        let resolve = |class: &str, id| java_library_constants(&host, "main", class.to_owned(), Some(RequestId(id)));
        let lists = || host.project("main").unwrap().library_roots.lock().len();
        assert_eq!(resolve("com.example.later.Paths", 1).await.unwrap(), None);
        assert!(resolve("com.example.api.Paths", 1).await.unwrap().is_some());
        jar("later", &[("com/example/later/Paths", &[("ROOT", Ok("/later"))])]);
        assert_eq!(resolve("com.example.later.Paths", 1).await.unwrap(), None);
        assert_eq!(lists(), 1);
        assert!(resolve("com.example.later.Paths", 2).await.unwrap().unwrap().contains("ROOT = \"/later\""));
        assert!(resolve("com.Acme.Paths", 2).await.unwrap().is_some());
        assert_eq!(lists(), 2);
        // A client that names no resolution lists them for each lookup.
        assert_eq!(lookup("com.example.last.Paths").await.unwrap(), None);
        jar("last", &[("com/example/last/Paths", &[("ROOT", Ok("/last"))])]);
        assert!(lookup("com.example.last.Paths").await.unwrap().is_some());
        assert_eq!(lists(), 2);
        host.close_project("main");
    }

    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_busy_or_failing_language_server_does_not_block_a_resolved_launch() {
        let wait = std::time::Duration::from_secs(5);
        // jdtls importing a Maven project: no answer for minutes (#6122).
        let busy = server_launch_extras(std::future::pending(), wait).await.unwrap();
        assert!(busy.java_home.is_none() && busy.class_paths.is_empty());
        assert!(!busy.path_list_separator.is_empty());
        let failed = server_launch_extras(async { Err(IdeError::unavailable("timed out")) }, wait).await.unwrap();
        assert!(failed.java_home.is_none());
        let home = JavaLaunchInfo { java_home: Some(PathBuf::from("/jdk").into()), ..Default::default() };
        let answered = server_launch_extras(async { Ok(home) }, wait).await.unwrap();
        assert!(answered.java_home.is_some());
        let cancelled = server_launch_extras(async { Err(IdeError::cancelled()) }, wait).await;
        assert_eq!(cancelled.unwrap_err().kind, ErrorKind::Cancelled);
    }

    #[tokio::test(start_paused = true)]
    async fn the_language_server_answers_while_the_build_runs() {
        let after = |seconds| tokio::time::sleep(std::time::Duration::from_secs(seconds));
        let started = tokio::time::Instant::now();
        let mut quick = std::pin::pin!(after(3));
        assert_eq!(alongside(after(4), quick.as_mut()).await, ((), Some(())));
        assert_eq!(started.elapsed().as_secs(), 4);
        // One still busy when the build ends goes on from where it is.
        let mut slow = std::pin::pin!(after(6));
        assert_eq!(alongside(after(4), slow.as_mut()).await, ((), None));
        slow.await;
        assert_eq!(started.elapsed().as_secs(), 10);
    }

    #[test]
    fn junit_launch_applies_the_surefire_configuration() {
        let surefire = ide_build::surefire::SurefireConfig {
            arg_line: vec!["-Xmx1g".into()],
            system_properties: [("openidea.fail".to_owned(), "true".to_owned())].into(),
            environment: [("TZ".to_owned(), "UTC".to_owned())].into(),
            working_directory: Some("work".into()),
            additional_classpath: vec!["/extra".into()],
            classpath_excludes: vec!["org.slf4j:slf4j-simple".into(), "com.acme:gone".into()],
        };
        let classpath = vec![
            "/m/target/test-classes".into(),
            "/m2/org/slf4j/slf4j-simple/2.0/slf4j-simple-2.0.jar".into(),
            "/gradle/files-2.1/com.acme/gone/1/abc/gone-1.jar".into(),
            "/m2/org/slf4j/slf4j-api/2.0/slf4j-api-2.0.jar".into(),
        ];
        let launch = junit_launch(Path::new("/m"), classpath, surefire, [PathBuf::from("/runner.jar")].into_iter());
        assert_eq!(
            launch.class_paths,
            ["/m/target/test-classes", "/m2/org/slf4j/slf4j-api/2.0/slf4j-api-2.0.jar", "/extra", "/runner.jar"]
        );
        assert_eq!(launch.vm_args, ["-Xmx1g", "-Dopenidea.fail=true"]);
        assert_eq!(launch.env["TZ"], "UTC");
        assert_eq!(launch.working_directory.as_deref(), Path::new("/m").join("work").to_str());
        assert_eq!(launch.surefire.len(), 6);
        let plain = junit_launch(Path::new("/m"), vec![], Default::default(), std::iter::empty());
        assert!(plain.surefire.is_empty() && plain.vm_args.is_empty() && plain.working_directory.is_none());
    }

    fn fake_jdk(dir: &Path, version: Option<&str>) -> PathBuf {
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(if cfg!(windows) { "java.exe" } else { "java" }), "").unwrap();
        if let Some(version) = version {
            std::fs::write(dir.join("release"), format!("JAVA_VERSION=\"{version}\"\n")).unwrap();
        }
        dir.to_path_buf()
    }

    #[test]
    fn a_server_jdk_older_than_the_module_release_is_not_used() {
        let tmp = tempfile::tempdir().unwrap();
        let jdk17 = fake_jdk(&tmp.path().join("17"), Some("17.0.12"));
        let jdk21 = fake_jdk(&tmp.path().join("21"), Some("21.0.4"));
        let unknown = fake_jdk(&tmp.path().join("unknown"), None);
        // (server JDK, module release, used?)
        let cases = [
            (&jdk17, Some(21), false),
            (&jdk17, Some(17), true),
            (&jdk17, Some(11), true),
            (&jdk17, None, true),
            (&jdk21, Some(21), true),
            (&unknown, None, true),
            (&unknown, Some(21), false),
        ];
        for (home, release, used) in cases {
            assert_eq!(server_java(home, release).is_some(), used, "{} for release {release:?}", home.display());
        }
        assert!(server_java(&tmp.path().join("missing"), None).is_none());
    }

    #[test]
    fn recognises_a_processor_recreating_its_output() {
        assert!(processor_recreated_a_file(
            "Internal error in the mapping processor: java.lang.RuntimeException: \
             javax.annotation.processing.FilerException: Source file already created: /m/target/generated-sources/annotations/a/AMapper__4Impl.java"
        ));
        assert!(processor_recreated_a_file(
            "javax.annotation.processing.FilerException: Attempt to recreate a file for type a.B"
        ));
        assert!(!processor_recreated_a_file("Source file already created"));
        assert!(!processor_recreated_a_file("cannot find symbol"));
    }

    #[test]
    fn a_delegated_launch_ignores_jdt_processor_recreate_errors() {
        let error = |message: &str| ide_lsp::jdtls::JavaCompileError {
            path: "src/main/java/a/A.java".into(),
            line: 1,
            column: 1,
            message: message.into(),
        };
        let mut info = JavaLaunchInfo {
            error_count: 2,
            errors: vec![
                error(
                    "javax.annotation.processing.FilerException: Source file already created: /m/AMapper__1Impl.java",
                ),
                error("cannot find symbol"),
            ],
            ..Default::default()
        };
        drop_processor_recreate_errors(&mut info);
        assert_eq!(info.error_count, 1);
        assert_eq!(info.errors.len(), 1);
        assert_eq!(info.errors[0].message, "cannot find symbol");
    }

    #[test]
    fn delegated_launches_with_jdt_errors_recompile_with_maven() {
        assert!(rebuild_on_jdt_errors(BuildPolicy::Make, true, 1));
        assert!(rebuild_on_jdt_errors(BuildPolicy::Automatic, true, 2));
        assert!(!rebuild_on_jdt_errors(BuildPolicy::Make, true, 0));
        assert!(!rebuild_on_jdt_errors(BuildPolicy::Make, false, 1));
        assert!(!rebuild_on_jdt_errors(BuildPolicy::MakeAndContinueOnErrors, true, 1));
    }

    #[test]
    fn maven_classpath_probe_failure_falls_back_to_jdtls_classpaths() {
        let maven = std::env::join_paths(["maven.jar", "snapshot.jar"]).unwrap().to_string_lossy().into_owned();
        let mut class_paths = vec!["snapshot.jar".to_owned()];
        let mut info =
            JavaLaunchInfo { class_paths: vec!["snapshot.jar".into(), "jdtls.jar".into()], ..Default::default() };
        merge_maven_launch_classpath(&mut class_paths, &mut info, Ok(maven), &[]).unwrap();
        assert_eq!(class_paths, ["snapshot.jar", "maven.jar"]);

        merge_maven_launch_classpath(&mut class_paths, &mut info, Err(IdeError::internal("offline dependency")), &[])
            .unwrap();
        assert_eq!(class_paths, ["snapshot.jar", "maven.jar", "jdtls.jar"]);
        assert!(info.hints[0].contains("offline dependency"), "{:?}", info.hints);
    }

    #[test]
    fn java_server_launch_classpath_includes_local_maven_system_jars() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let jar = ["src", "main", "resources", "lib", "offline.jar"].iter().fold(root.clone(), |p, c| p.join(c));
        std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
        std::fs::write(&jar, "").unwrap();
        std::fs::write(
            root.join("pom.xml"),
            r#"<project><groupId>demo</groupId><artifactId>app</artifactId><version>1</version>
            <dependencies><dependency><groupId>local</groupId><artifactId>offline</artifactId><version>1</version>
            <scope>system</scope><systemPath>${pom.basedir}/src/main/resources/lib/offline.jar</systemPath>
            </dependency></dependencies></project>"#,
        )
        .unwrap();
        let model = ide_build::load(&root, &root.join("cache"), None);
        let jar = jar.to_string_lossy().into_owned();
        let mut info = JavaLaunchInfo { class_paths: vec!["classes".into()], ..Default::default() };
        apply_maven_system_classpath(&mut info, &root, &model, &root);
        apply_maven_system_classpath(&mut info, &root, &model, &root);
        assert_eq!(info.class_paths, ["classes", &jar]);

        info.class_paths.pop();
        info.module_paths.push(jar);
        apply_maven_system_classpath(&mut info, &root, &model, &root);
        assert_eq!(info.class_paths, ["classes"]);
    }

    /// Maven's launch classpath lists the module's and its reactor siblings' outputs, which
    /// the launch already runs from a snapshot: listed twice, MyBatis loads each mapper XML
    /// twice and fails with "XML fragments parsed from previous mappers already contains value".
    #[test]
    fn maven_classpath_leaves_out_outputs_the_launch_runs_from_a_snapshot() {
        let web = PathBuf::from("/work/haoke/haoke-web/target/classes");
        let service = PathBuf::from("/work/haoke/haoke-service/target/classes");
        let maven = std::env::join_paths([
            "/work/haoke/haoke-web/target/classes/",
            "/work/haoke/haoke-service/target/classes",
            "/work/haoke/haoke-api/target/classes",
            "/m2/mybatis.jar",
        ])
        .unwrap()
        .to_string_lossy()
        .into_owned();
        let mut class_paths = vec!["/cache/launch-x/0".to_owned(), "/cache/launch-x/1".to_owned()];
        let mut info = JavaLaunchInfo::default();
        merge_maven_launch_classpath(&mut class_paths, &mut info, Ok(maven), &[web, service]).unwrap();
        assert_eq!(
            class_paths,
            ["/cache/launch-x/0", "/cache/launch-x/1", "/work/haoke/haoke-api/target/classes", "/m2/mybatis.jar"]
        );
    }

    #[test]
    fn delegated_maven_without_jdtls_prefers_maven_classpath_over_server_classpath() {
        let server = ide_lsp::java_project::ServerClasspath {
            classpath: ide_lsp::jdtls::JavaClasspath {
                project_root: Some(PathBuf::from("/work/child").into()),
                // Static server resolver kept an excluded parent transitive jar (#5586).
                class_paths: vec![
                    "/work/child/target/classes".into(),
                    "/m2/log4j-slf4j-impl-2.12.1.jar".into(),
                    "/m2/logback-classic.jar".into(),
                ],
                module_paths: vec![],
            },
            jdk_home: Some(PathBuf::from("/jdk8")),
        };
        let maven = std::env::join_paths(["/work/child/target/classes", "/m2/logback-classic.jar"])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let mut class_paths = vec!["/work/child/target/classes".to_owned()];
        let mut info = JavaLaunchInfo::default();
        apply_without_jdtls_classpath(&mut class_paths, &mut info, Some(server), false, true, true, || Ok(maven))
            .unwrap();
        assert_eq!(class_paths, ["/work/child/target/classes", "/m2/logback-classic.jar"]);
        assert_eq!(info.project_root, Some(PathBuf::from("/work/child").into()));
        assert_eq!(info.java_home, Some(PathBuf::from("/jdk8").into()));
        assert!(info.hints.is_empty(), "{:?}", info.hints);
    }

    #[test]
    fn delegated_maven_without_jdtls_falls_back_to_server_classpath_on_probe_error() {
        let server = ide_lsp::java_project::ServerClasspath {
            classpath: ide_lsp::jdtls::JavaClasspath {
                project_root: Some(PathBuf::from("/work/child").into()),
                class_paths: vec!["/m2/server-fallback.jar".into()],
                module_paths: vec![],
            },
            jdk_home: None,
        };
        let mut class_paths = vec!["/work/child/target/classes".to_owned()];
        let mut info = JavaLaunchInfo::default();
        apply_without_jdtls_classpath(&mut class_paths, &mut info, Some(server), false, true, true, || {
            Err(IdeError::internal("maven offline"))
        })
        .unwrap();
        assert_eq!(class_paths, ["/work/child/target/classes", "/m2/server-fallback.jar"]);
        assert!(info.hints[0].contains("maven offline"), "{:?}", info.hints);
    }

    /// A module java-analyzer has no project for answers like a server that doesn't
    /// report classpaths at all: Maven resolves it.
    #[test]
    fn a_maven_module_without_a_server_classpath_takes_the_maven_one() {
        let maven = std::env::join_paths(["/work/child/target/classes", "/m2/guava.jar"])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let mut class_paths = vec!["/work/child/target/classes".to_owned()];
        let mut info = JavaLaunchInfo::default();
        apply_without_jdtls_classpath(&mut class_paths, &mut info, None, false, true, false, || Ok(maven)).unwrap();
        assert_eq!(class_paths, ["/work/child/target/classes", "/m2/guava.jar"]);
        assert!(info.hints.is_empty(), "{:?}", info.hints);
    }

    #[test]
    fn cancelled_maven_classpath_probe_propagates_without_fallback() {
        let mut class_paths = vec!["snapshot.jar".to_owned()];
        let mut info = JavaLaunchInfo { class_paths: vec!["jdtls.jar".into()], ..Default::default() };
        let error =
            merge_maven_launch_classpath(&mut class_paths, &mut info, Err(IdeError::cancelled()), &[]).unwrap_err();
        assert_eq!(error.kind, ErrorKind::Cancelled);
        assert_eq!(class_paths, ["snapshot.jar"]);
        assert!(info.hints.is_empty());
    }

    #[test]
    fn rebuild_delegates_maven_builds_to_the_build_system() {
        assert!(delegates_to_external_build(true, BuildPolicy::Rebuild, false, false, false));
        assert!(delegates_to_external_build(true, BuildPolicy::Automatic, true, false, false));
        assert!(delegates_to_external_build(true, BuildPolicy::Make, false, true, false));
        assert!(!delegates_to_external_build(true, BuildPolicy::Automatic, false, false, false));
        assert!(!delegates_to_external_build(true, BuildPolicy::Make, false, false, false));
        assert!(!delegates_to_external_build(false, BuildPolicy::Rebuild, false, false, false));
        assert!(delegates_to_external_build(true, BuildPolicy::Automatic, false, false, true));
        assert!(delegates_to_external_build(true, BuildPolicy::Make, false, false, true));
        assert!(!delegates_to_external_build(false, BuildPolicy::Automatic, false, false, true));
    }

    #[test]
    fn shared_builds_do_not_join_plain_java_launches_only_because_of_legacy_null_records() {
        use std::{fs, sync::Arc};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let cache_dir = root.join("cache");
        fs::write(
            root.join("pom.xml"),
            concat!(
                "<project><groupId>sample</groupId><artifactId>root</artifactId><version>1</version>",
                "<packaging>pom</packaging><modules><module>leader</module><module>plain</module>",
                "<module>dirty</module></modules></project>",
            ),
        )
        .unwrap();
        for name in ["leader", "plain", "dirty"] {
            let module = root.join(name);
            fs::create_dir_all(module.join("src/main/java")).unwrap();
            fs::write(module.join("src/main/java/Main.java"), "class Main {}").unwrap();
            fs::write(
                module.join("pom.xml"),
                format!(
                    "<project><groupId>sample</groupId><artifactId>{name}</artifactId><version>1</version></project>"
                ),
            )
            .unwrap();
            let records = cache_dir.join("java-launch/records").join(name);
            fs::create_dir_all(&records).unwrap();
            fs::write(records.join("main.json"), b"null").unwrap();
        }
        fs::create_dir_all(root.join("dirty/target/classes")).unwrap();
        fs::write(root.join("dirty/target/classes/Old.class"), "old-output").unwrap();
        let model = ide_build::load(root, &cache_dir, None);
        let waiting = ["plain", "dirty"]
            .into_iter()
            .map(|name| {
                Arc::new(cache::WaitingLaunch {
                    module: root.join(name),
                    test: false,
                    policy: BuildPolicy::Automatic,
                    events: None,
                })
            })
            .collect();
        let joined = joining_launches(root, &cache_dir, &model, &root.join("leader"), false, waiting, false);
        assert_eq!(joined.iter().map(|launch| &launch.module).collect::<Vec<_>>(), [&root.join("dirty")]);
    }

    #[test]
    fn successful_external_compilation_does_not_erase_scoped_jdt_errors() {
        for (failure, expected) in
            [(None, JavaBuildStatus::WithErrors), (Some("compile failed"), JavaBuildStatus::Failed)]
        {
            let mut info = JavaLaunchInfo {
                error_count: 1,
                errors: vec![ide_lsp::jdtls::JavaCompileError {
                    path: "src/main/java/Main.java".into(),
                    line: 4,
                    column: 28,
                    message: "missingName cannot be resolved to a variable".into(),
                }],
                ..Default::default()
            };
            let errors = info.errors.clone();
            apply_external_build_result(&mut info, failure.map(str::to_owned), false);
            assert_eq!(info.build, Some(expected));
            assert_eq!(info.error_count, 1);
            assert_eq!(info.errors, errors);
            assert_eq!(info.hints, failure.into_iter().collect::<Vec<_>>());
        }
        let mut info = JavaLaunchInfo::default();
        apply_external_build_result(&mut info, None, false);
        assert_eq!(info.build, Some(JavaBuildStatus::Succeeded));
    }

    #[test]
    fn authoritative_external_result_clears_stale_jdt_errors() {
        let mut info = JavaLaunchInfo {
            error_count: 7,
            errors: vec![ide_lsp::jdtls::JavaCompileError {
                path: "src/main/java/Main.java".into(),
                line: 0,
                column: 0,
                message: "stale JDT diagnostic".into(),
            }],
            ..Default::default()
        };
        apply_external_build_result(&mut info, None, true);
        assert_eq!(info.build, Some(JavaBuildStatus::Succeeded));
        assert_eq!(info.error_count, 0);
        assert!(info.errors.is_empty());
    }

    #[test]
    fn library_scopes_filter_jdt_classpaths_and_module_paths() {
        use ide_core::settings::{DependencyScope, ProjectLibrary};
        let root = tempfile::tempdir().unwrap();
        let scopes =
            [DependencyScope::Compile, DependencyScope::Runtime, DependencyScope::Test, DependencyScope::Provided];
        let libraries: Vec<_> = scopes
            .iter()
            .enumerate()
            .map(|(i, scope)| ProjectLibrary {
                classes: vec![format!("lib/{i}.jar")],
                scope: *scope,
                ..Default::default()
            })
            .collect();
        let paths: Vec<_> =
            (0..4).map(|i| root.path().join(format!("lib/{i}.jar")).to_string_lossy().into_owned()).collect();
        for test in [false, true] {
            let mut info =
                JavaLaunchInfo { class_paths: paths.clone(), module_paths: paths.clone(), ..Default::default() };
            apply_library_classpath(&mut info, root.path(), &libraries, test);
            let expected = if test { &paths[..] } else { &paths[..2] };
            assert_eq!(info.class_paths, expected);
            assert_eq!(info.module_paths, expected);
        }
        let mut info = JavaLaunchInfo::default();
        apply_library_classpath(&mut info, root.path(), &libraries, false);
        assert_eq!(info.class_paths, &paths[..2]);

        // Directory library roots expand to the JAR files inside them.
        let web_lib = root.path().join("WebRoot/WEB-INF/lib");
        std::fs::create_dir_all(&web_lib).unwrap();
        let a_jar = web_lib.join("a.jar");
        let b_jar = web_lib.join("b.jar");
        std::fs::write(&a_jar, b"").unwrap();
        std::fs::write(&b_jar, b"").unwrap();
        let dir_libs = vec![ProjectLibrary {
            name: "web".into(),
            classes: vec!["WebRoot/WEB-INF/lib".into()],
            scope: DependencyScope::Compile,
            ..Default::default()
        }];
        let mut dir_info = JavaLaunchInfo::default();
        apply_library_classpath(&mut dir_info, root.path(), &dir_libs, false);
        assert_eq!(
            dir_info.class_paths,
            vec![a_jar.to_string_lossy().into_owned(), b_jar.to_string_lossy().into_owned()]
        );
    }

    /// JDT LS and our build model spell a module output differently on Windows; the
    /// snapshot must still replace it, or resources (MyBatis mapper XML) load twice.
    #[test]
    fn snapshots_replace_outputs_however_windows_spells_them() {
        let built = PathBuf::from(r"D:\workspace\arm\arm-web\target/classes");
        let jdtls = [
            r"D:\workspace\arm\arm-web\target\classes",
            r"d:\workspace\arm\arm-web\target\classes",
            r"D:/workspace/arm/arm-web/target/classes/",
            r"\\?\D:\workspace\arm\arm-web\target\classes",
        ];
        for spelled in jdtls {
            let mut info = JavaLaunchInfo {
                class_paths: vec![spelled.into(), r"D:\m2\mybatis.jar".into()],
                module_paths: vec![spelled.into()],
                ..Default::default()
            };
            use_snapshot_on(&mut info, std::slice::from_ref(&built), std::path::Path::new(r"C:\cache\launch-x"), true);
            assert_eq!(info.class_paths, [r"D:\m2\mybatis.jar"], "{spelled}");
            assert_eq!(
                info.module_paths,
                [std::path::Path::new(r"C:\cache\launch-x").join("0").to_string_lossy()],
                "{spelled}"
            );
        }
        assert!(same_entry(r"\\?\UNC\server\share\app\target\classes", r"\\server\share\app\target/classes", true));
        // Different directories stay different, and other platforms keep case and `\`.
        assert!(!same_entry(r"D:\a\target\classes", r"D:\a\target\test-classes", true));
        assert!(!same_entry("/work/App/target/classes", "/work/app/target/classes", false));
        assert!(!same_entry(r"/work/a\b", "/work/a/b", false));
        assert!(same_entry("/work/app/target/classes/", "/work/app/target/classes", false));
    }

    #[test]
    fn launch_snapshots_survive_jdt_overwrites_and_replace_module_outputs() {
        let root = tempfile::tempdir().unwrap();
        let app = root.path().join("app/target/classes");
        let lib = root.path().join("lib/target/classes");
        for dir in [&app, &lib] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("Channel.class"), "Maven bytecode").unwrap();
        }
        let mut info = JavaLaunchInfo {
            class_paths: vec![app.to_string_lossy().into_owned(), "stdlib.jar".into()],
            module_paths: vec![lib.to_string_lossy().into_owned()],
            ..Default::default()
        };
        let snapshot = tempfile::tempdir().unwrap();
        for (i, source) in [&app, &lib].iter().enumerate() {
            ide_vfs::copy(source, &snapshot.path().join(i.to_string())).unwrap();
        }
        let paths = use_snapshot(&mut info, &[app.clone(), lib.clone()], snapshot.path());
        assert_eq!(paths, [snapshot.path().join("0")]);
        assert_eq!(info.class_paths, ["stdlib.jar"]);
        assert_eq!(info.module_paths, [snapshot.path().join("1").to_string_lossy().into_owned()]);
        std::fs::write(app.join("Channel.class"), "JDT error stub").unwrap();
        std::fs::remove_dir_all(lib).unwrap();
        for index in ["0", "1"] {
            assert_eq!(
                std::fs::read_to_string(snapshot.path().join(index).join("Channel.class")).unwrap(),
                "Maven bytecode"
            );
        }
    }

    #[test]
    fn launch_covered_roots_excludes_aggregator_and_unrelated_modules() {
        let root = PathBuf::from("/workspace");
        let project = |dir: &str, artifact: &str| ide_build::maven::MavenProject {
            pom: if dir.is_empty() { "pom.xml".into() } else { format!("{dir}/pom.xml") },
            dir: dir.into(),
            group_id: "t".into(),
            artifact_id: artifact.into(),
            version: "1".into(),
            packaging: if dir.is_empty() { "pom".into() } else { "jar".into() },
            display_name: artifact.into(),
            aggregated: !dir.is_empty(),
            ..Default::default()
        };
        let mut maven = ide_build::maven::MavenModel::default();
        maven.projects =
            vec![project("", "root"), project("app", "app"), project("core", "core"), project("other", "other")];
        let model = BuildModel { maven: Some(maven), ..Default::default() };
        let covered = launch_covered_roots(
            &root,
            &model,
            &[root.join("app")],
            &[root.join("app/target/classes"), root.join("core/target/classes")],
        );
        assert_eq!(covered, [root.join("app"), root.join("core")]);
        assert!(in_launch_scope(&root.join("core/src/main/java/C.java"), &covered, false));
        assert!(!in_launch_scope(&root.join("core/src/test/java/CTest.java"), &covered, false));
        assert!(in_launch_scope(&root.join("core/src/test/java/CTest.java"), &covered, true));
        assert!(!in_launch_scope(&root.join("other/src/main/java/O.java"), &covered, true));
    }

    #[test]
    fn publish_launch_service_diagnostics_clears_compiled_and_keeps_unrelated_warnings() {
        let temp = tempfile::tempdir().unwrap();
        let main_file = temp.path().join("app/src/main/java/A.java");
        let warn_file = temp.path().join("app/src/main/java/W.java");
        let test_file = temp.path().join("app/src/test/java/ATest.java");
        for f in [&main_file, &warn_file, &test_file] {
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, "class X {}").unwrap();
        }
        let reported = crate::build_problems::ReportedFiles::default();
        reported.insert(main_file.clone(), false);
        reported.insert(warn_file.clone(), true);
        reported.insert(test_file.clone(), false);

        let events: std::sync::Arc<parking_lot::Mutex<Vec<(PathBuf, usize)>>> = std::sync::Arc::default();
        let seen = events.clone();
        let sink: ide_core::SharedSink = std::sync::Arc::new(move |event: ide_core::IdeEvent| {
            if let ide_core::IdeEvent::Diagnostics { path, source, items } = event
                && source == compile::DIAGNOSTICS_SOURCE
            {
                seen.lock().push((path.to_path_buf(), items.len()));
            }
        });
        let outputs = LaunchOutputs {
            compiled_sources: std::collections::BTreeSet::from([main_file.clone()]),
            ..Default::default()
        };
        let covered = vec![temp.path().join("app")];
        publish_launch_service_diagnostics(&reported, &sink, &outputs, &covered, false);
        assert_eq!(*events.lock(), [(main_file.clone(), 0)]);
        let mut remaining = reported.paths();
        remaining.sort();
        assert_eq!(remaining, [warn_file, test_file]);
    }
}

/// The compile-time constants of library class `class_name` (`com.acme.Api`, `com.acme.Api$Paths`)
/// as Java source (`package com.acme; public final class Api { public static final String BASE = "/api"; }`), read from
/// the first library jar of the project that has it; `None` when none does. Lets source
/// scans (Spring mapping paths) resolve constants a dependency declares. Lookups with the same
/// `resolution` share one listing of the project's libraries.
#[command(trust = trusted)]
pub async fn java_library_constants(
    host: &Host,
    window: &str,
    class_name: String,
    // Clients before it send none.
    #[default] resolution: Option<RequestId>,
) -> IdeResult<Option<String>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let valid = !class_name.is_empty()
        && class_name
            .split(['.', '$'])
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_alphanumeric() || c == '_'));
    if !valid {
        return Ok(None);
    }
    host.blocking(move || {
        let libraries = project_library_roots(&project, resolution);
        // `a.Paths.V1` is `a/Paths/V1.class` in any library, else, `Paths` looking like a class, its
        // member `a/Paths$V1.class`.
        let parts: Vec<&str> = class_name.split('.').collect();
        let classes = (1..=parts.len())
            .rev()
            .filter(|&top| top == parts.len() || parts[top - 1].starts_with(|c: char| c.is_ascii_uppercase()))
            .map(|top| [parts[..top].join(".")].into_iter().chain(parts[top..].iter().map(|p| p.to_string())))
            .map(|names| names.collect::<Vec<_>>().join("$"));
        let archives: Vec<PathBuf> =
            libraries.iter().filter_map(|path| Some(ide_vfs::split_archive_path(path)?.0)).collect();
        for class in classes {
            let entry = format!("{}.class", class.replace('.', "/"));
            let having = library_classes::having(&project.library_classes, &archives, &entry);
            for path in libraries.iter() {
                let bytes = match ide_vfs::split_archive_path(path) {
                    Some((archive, _)) if having.contains(&archive.as_path()) => {
                        ide_vfs::read_archive_entry(&archive, &entry).ok().map(|(bytes, _)| bytes)
                    }
                    Some(_) => None,
                    None => std::fs::read(path.join(&entry)).ok(),
                };
                let Some(bytes) = bytes else { continue };
                if let Some(decl) = ide_build::jbuild::annotation_decl(&bytes) {
                    return Ok(Some(annotation_source(&decl)));
                }
                let Some(constants) = ide_build::jbuild::constant_fields(&bytes) else { continue };
                return Ok(Some(constants_source(&class, &constants)));
            }
        }
        Ok(None)
    })
    .await
}

/// The [`library_roots`] listed for the last few resolutions (`java_library_constants`), newest first.
pub(crate) type LibraryRootsCache = parking_lot::Mutex<Vec<(RequestId, std::sync::Arc<[PathBuf]>)>>;

/// [`library_roots`] of the window's build. Listing them walks the project, so the lookups of one
/// `resolution` share a list; the next one lists again, as dependencies change without an event.
fn project_library_roots(
    project: &crate::project::Project,
    resolution: Option<RequestId>,
) -> std::sync::Arc<[PathBuf]> {
    let list = || {
        let scope = workspace::window_scope(project);
        library_roots(&scope.root, &load(&scope), &scope.cache, &scope.settings).into()
    };
    let Some(resolution) = resolution else { return list() };
    // Held while listing: lookups that arrive together list once.
    let mut listed = project.library_roots.lock();
    if let Some((_, roots)) = listed.iter().find(|(id, _)| *id == resolution) {
        return roots.clone();
    }
    let roots: std::sync::Arc<[PathBuf]> = list();
    listed.insert(0, (resolution, roots.clone()));
    // Each framework's index, open editor and window may be resolving at once, a stale one beside it.
    listed.truncate(16);
    roots
}

/// The roots (jars, `jar!/` paths and class folders) of the build's dependencies and the
/// Project Structure libraries, as External Libraries lists them.
fn library_roots(root: &Path, model: &BuildModel, build_cache: &Path, settings: &Settings) -> Vec<PathBuf> {
    library_groups(root, model, build_cache, settings, (root, &globset::GlobSet::empty()))
        .into_iter()
        .flat_map(|g| g.roots)
        .map(|library| library.path.0)
        .collect()
}

/// `excludes`: the exclusion globs and the folder they are matched from.
fn library_groups(
    root: &Path,
    model: &BuildModel,
    build_cache: &Path,
    settings: &Settings,
    (excludes_root, excludes): (&Path, &globset::GlobSet),
) -> Vec<ide_sdk::libraries::LibraryGroup> {
    let deps: Vec<ide_sdk::libraries::BuildDependency> = ide_build::dependency_coordinates(root, model, build_cache)
        .into_iter()
        .map(|c| ide_sdk::libraries::BuildDependency {
            gradle: c.gradle,
            group: c.group_id,
            artifact: c.artifact_id,
            version: c.version,
        })
        .collect();
    // A project in an excluded folder is left out whole, as the walk from `excludes_root` would.
    let start_excluded = root
        .ancestors()
        .take_while(|dir| *dir != excludes_root)
        .any(|dir| crate::project::is_excluded_dir(excludes_root, excludes, dir));
    let skip_dir =
        |dir: &Path| (start_excluded && dir == root) || crate::project::is_excluded_dir(excludes_root, excludes, dir);
    [
        ide_sdk::libraries::dependency_groups(root, settings, &deps),
        ide_sdk::libraries::project_libraries_stream(
            root,
            settings,
            &[],
            &skip_dir,
            &CancellationToken::new(),
            &|_| {},
        ),
    ]
    .concat()
}

/// The classpath groovy-language-server compiles the project's scripts against: the jars and
/// class folders of its libraries, from the build model last loaded or synced (no build runs).
/// The JDK is the server's own, and source archives hold no classes.
pub(crate) fn groovy_classpath(scope: &workspace::Scope, excludes: (&Path, &globset::GlobSet)) -> Vec<String> {
    let workspace::Scope { root, cache, settings, .. } = scope;
    let model = load(scope);
    let mut seen = std::collections::HashSet::new();
    library_groups(root, &model, cache, settings, excludes)
        .into_iter()
        .filter(|g| g.kind != "jdk")
        .flat_map(|g| g.roots)
        .filter(|r| !r.name.ends_with("-sources.jar") && r.name != "src.zip")
        .map(|r| r.path.0)
        .map(|path| ide_vfs::split_archive_path(&path).map_or(path, |(archive, _)| archive))
        .filter(|path| seen.insert(path.clone()))
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

/// `constants` of `class` as the source of a class declaring them.
fn constants_source(class: &str, constants: &[(String, ide_build::jbuild::ConstantValue)]) -> String {
    use ide_build::jbuild::ConstantValue as V;
    let (package, name) = class.rsplit_once('.').unwrap_or(("", class));
    let name = name.rsplit('$').next().unwrap_or(name);
    let mut out = if package.is_empty() { String::new() } else { format!("package {package};\n") };
    out.push_str(&format!("public final class {name} {{\n"));
    for (field, value) in constants {
        let (ty, literal) = match value {
            V::String(s) => ("String", java_string_literal(s)),
            V::Integer(n) => ("long", format!("{n}L")),
            V::Float(f) => ("double", format!("{f:?}")),
            V::Boolean(b) => ("boolean", b.to_string()),
            V::Char(_) => continue,
        };
        out.push_str(&format!("  public static final {ty} {field} = {literal};\n"));
    }
    out.push_str("}\n");
    out
}

/// `decl` as Java source of the annotation declaration (`@RequestMapping @interface OpenApi { … }`).
fn annotation_source(decl: &ide_build::jbuild::AnnotationDecl) -> String {
    let (package, name) = decl.name.rsplit_once('.').unwrap_or(("", &decl.name));
    let mut out = if package.is_empty() { String::new() } else { format!("package {package};\n") };
    for meta in &decl.annotations {
        out.push_str(&format!("@{}\n", annotation_use_source(meta)));
    }
    out.push_str(&format!("public @interface {name} {{\n"));
    for member in &decl.members {
        for ann in &member.annotations {
            out.push_str(&format!("  @{}\n", annotation_use_source(ann)));
        }
        out.push_str(&format!("  {} {}()", member.ty, member.name));
        if let Some(default) = &member.default {
            out.push_str(&format!(" default {}", element_value_source(default)));
        }
        out.push_str(";\n");
    }
    out.push_str("}\n");
    out
}

fn annotation_use_source(ann: &ide_build::jbuild::AnnotationUse) -> String {
    if ann.values.is_empty() {
        return ann.ty.clone();
    }
    let values: Vec<String> =
        ann.values.iter().map(|(name, value)| format!("{name} = {}", element_value_source(value))).collect();
    format!("{}({})", ann.ty, values.join(", "))
}

fn element_value_source(value: &ide_build::jbuild::ElementValue) -> String {
    use ide_build::jbuild::ElementValue as V;
    match value {
        V::String(s) => java_string_literal(s),
        V::Integer(n) => n.to_string(),
        V::Float(f) => format!("{f:?}"),
        V::Boolean(b) => b.to_string(),
        V::Char(c) => format!("'{}'", c.escape_default()),
        V::Enum { ty, name } => format!("{ty}.{name}"),
        V::Class(ty) => format!("{ty}.class"),
        V::Annotation(a) => annotation_use_source(a),
        V::Array(items) => {
            let items: Vec<String> = items.iter().map(element_value_source).collect();
            format!("{{{}}}", items.join(", "))
        }
    }
}

fn java_string_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

ide_command::domain!(java: java_build_workspace, java_debug_adapter, java_debug_server, java_javadoc, java_jshell, java_junit_runner, java_library_constants, java_project_name, java_resolve_launch);

#[cfg(test)]
mod unmanaged_launch_tests {
    use super::{BuildModel, unbuilt_by_tool, unmanaged_libraries, unmanaged_roots};
    use ide_build::compile::StructureRoots;
    use ide_core::settings::{ProjectLibrary, ProjectStructureSettings};

    #[test]
    fn a_project_without_a_build_tool_gets_its_source_folders_and_lib_jars() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let ps = ProjectStructureSettings::default();
        assert!(unbuilt_by_tool(&BuildModel::default()));
        assert!(unmanaged_libraries(root, &ps).is_empty(), "no lib folder");
        std::fs::create_dir_all(root.join("lib")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("test")).unwrap();
        assert!(unmanaged_libraries(root, &ps).is_empty(), "no jar in lib");
        std::fs::write(root.join("lib/junit.jar"), "").unwrap();
        assert_eq!(unmanaged_libraries(root, &ps)[0].classes, ["lib/**/*.jar"]);
        let configured = ProjectStructureSettings {
            libraries: vec![ProjectLibrary { name: "own".into(), ..Default::default() }],
            ..Default::default()
        };
        assert_eq!(unmanaged_libraries(root, &configured).len(), 1, "configured libraries stay as they are");

        let mut roots = StructureRoots::default();
        unmanaged_roots(root, &ps, &mut roots);
        assert_eq!((roots.sources, roots.tests), (vec![root.join("src")], vec![root.join("test")]));
        let mut marked = StructureRoots { sources: vec![root.join("code")], ..Default::default() };
        unmanaged_roots(root, &ps, &mut marked);
        assert_eq!((marked.sources, marked.tests.len()), (vec![root.join("code")], 0), "marked folders win");
    }
}
