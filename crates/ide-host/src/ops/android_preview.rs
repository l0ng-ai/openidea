//! Android XML layout and Jetpack Compose preview commands: status, verified engine installation,
//! x64/native JDK 21+ download, PNG cache management, ASM `@Preview` discovery, and resident worker rendering.

use super::blocking;
use super::build as build_ops;
use crate::ops::Channel;
use crate::{Host, Project};
use ide_android_preview::cache::{CacheMeta, CacheStats, DEFAULT_MAX_CACHED_PNGS, PreviewCache};
use ide_android_preview::compose::{
    ComposePreviewItem, ComposeRenderConfig, detect_compose_preview_in_file, parse_kotlin_package,
    scan_compose_previews_in_source,
};
use ide_android_preview::engine::{
    ENGINE_VERSION, engine_dir, estimated_download_bytes, install_engine, installed_engine, required_jvm_arch,
    uninstall_engine,
};
use ide_android_preview::image_vector::{ParsedImageVector, parse_image_vectors_in_file};
use ide_android_preview::jdk::{MIN_PREVIEW_JAVA, resolve_jdk};
use ide_android_preview::res::{
    ResolvedLayoutContext, derive_gradle_module_path, find_enclosing_gradle_root, resolve_layout_context,
};
use ide_android_preview::scanner::scan_compose_previews;
use ide_android_preview::worker::{
    COMPOSE_RENDER_TIMEOUT, PreviewDiagnostic, RenderConfig, WorkerLaunchSpec, XML_RENDER_TIMEOUT,
};
use ide_build::android_preview::{
    FastCompileOutcome, PreviewGradleModel, PreviewModelRequest, compile_preview_module, extract_preview_model,
    fast_compile_kotlin_file, fast_compile_overlay_dir, find_cached_ui_tooling_jars, load_cached_preview_model,
};
use ide_command::command;
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath, RequestId};
use ide_sdk::java::{Jdk, add_jdk_root, jdk_at, jdtls_jdks, rescan_jdks};
use ide_tools::platform::{Arch, Os, Platform};
use ide_tools::{InstallEvent, Tools};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

static FORCED_RENDER_SEQ: AtomicU64 = AtomicU64::new(1);

/// Whether a preview render request targets an Android XML layout or a Compose `@Preview` function.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AndroidPreviewKind {
    #[default]
    Xml,
    Compose,
}

/// Snapshot of Android Preview readiness (engine, JDK 21+, cache, trust, and optional file context).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidPreviewStatus {
    pub engine_installed: bool,
    pub engine_version: String,
    pub engine_dir: IpcPath,
    pub estimated_download_bytes: u64,
    pub jdk_ready: bool,
    pub jdk_home: Option<IpcPath>,
    pub jdk_major: Option<u32>,
    pub jdk_arch: Option<String>,
    pub jdk_error: Option<String>,
    pub min_java: u32,
    pub required_arch: String,
    pub windows_arm64: bool,
    pub cache_files: u64,
    pub cache_bytes: u64,
    pub worker_running: bool,
    pub trusted: bool,
    pub default_theme: Option<String>,
    pub res_dirs: Vec<IpcPath>,
    pub module_path: Option<String>,
    pub variant: Option<String>,
    /// Lightweight `.kt` check whether `file_path` contains a Compose `@Preview` or preview import.
    pub has_compose_preview: bool,
    /// Cached `hasUiTooling` status from the module's last Gradle preview model extraction, if available.
    pub has_ui_tooling: Option<bool>,
}

/// Request to scan compiled `.class` bytecode (via ASM in the Java worker) for Compose `@Preview` functions.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidPreviewListRequest {
    pub file_path: PathBuf,
    /// When `true`, compiles the owning module/variant via Gradle before scanning `.class` outputs.
    #[serde(default)]
    pub compile: bool,
}

/// Discovered Compose `@Preview` / Multipreview entries for a Kotlin file plus `ui-tooling` readiness.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidPreviewListResult {
    pub previews: Vec<ComposePreviewItem>,
    pub has_ui_tooling: bool,
    pub module_path: Option<String>,
    pub variant: Option<String>,
    pub compiled: bool,
}

/// Parameters for rendering an Android XML layout or Jetpack Compose `@Preview` to a cached PNG.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidPreviewRenderRequest {
    pub file_path: PathBuf,
    #[serde(default)]
    pub kind: AndroidPreviewKind,
    pub width_px: u32,
    pub height_px: u32,
    pub density: u32,
    pub night: bool,
    pub locale: String,
    /// Explicit theme (`@android:style/...` or `@style/...`); `None`, empty, or `"auto"` uses `AndroidManifest.xml`.
    pub theme: Option<String>,
    pub api_level: u32,
    /// Bypasses cache and resets the automatic restart breaker (used by manual Refresh).
    #[serde(default)]
    pub force: bool,
    /// Compose `@Preview` owning class FQCN (required when `kind == Compose`).
    #[serde(default)]
    pub fqcn: Option<String>,
    /// Compose `@Preview` function name (required when `kind == Compose`).
    #[serde(default)]
    pub method: Option<String>,
    /// Compose width in dp; `None` uses `wrap_content` + `RenderingMode.SHRINK`.
    #[serde(default)]
    pub width_dp: Option<u32>,
    /// Compose height in dp; `None` uses `wrap_content` + `RenderingMode.SHRINK`.
    #[serde(default)]
    pub height_dp: Option<u32>,
    #[serde(default)]
    pub font_scale: Option<f32>,
    #[serde(default)]
    pub show_background: Option<bool>,
    #[serde(default)]
    pub background_color: Option<String>,
    #[serde(default)]
    pub show_system_ui: Option<bool>,
    #[serde(default)]
    pub wallpaper: Option<i32>,
    #[serde(default)]
    pub device: Option<String>,
    #[serde(default)]
    pub preview_wrapper_provider: Option<String>,
    #[serde(default)]
    pub parameter_provider: Option<String>,
    #[serde(default)]
    pub parameter_provider_index: Option<u32>,
    /// When `true` (Compose), runs Gradle `compile<Variant>Kotlin` + `process<Variant>Resources` first.
    #[serde(default)]
    pub compile: bool,
}

/// Rendered PNG file path, cache/render version key, dimensions, and diagnostics.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidPreviewRenderResult {
    pub png_path: IpcPath,
    pub version: String,
    pub width: u32,
    pub height: u32,
    pub diagnostics: Vec<PreviewDiagnostic>,
    pub cached: bool,
    pub resolved_theme: String,
    pub module_path: Option<String>,
    pub variant: Option<String>,
    pub has_ui_tooling: Option<bool>,
}

fn arch_label(arch: Arch) -> &'static str {
    match arch {
        Arch::X64 => "x64",
        Arch::Arm64 => "arm64",
    }
}

/// Dedicated folder for x64 JDKs downloaded on Windows ARM64 so they never collide with native ARM64 JDKs.
fn preview_x64_jdks_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("android-preview").join("jdks-x64")
}

fn collect_jdks_in_dir(dir: &Path, out: &mut Vec<Jdk>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        for candidate in [path.clone(), path.join("Contents").join("Home")] {
            if let Some(jdk) = jdk_at(&candidate)
                && !out.iter().any(|existing| existing.home == jdk.home)
            {
                out.push(jdk);
            }
        }
    }
}

fn collect_preview_jdks(data_dir: &Path) -> Vec<Jdk> {
    let mut jdks = jdtls_jdks(MIN_PREVIEW_JAVA, data_dir).to_vec();
    for dir in [ide_tools::jdk::jdks_dir(data_dir), preview_x64_jdks_dir(data_dir)] {
        collect_jdks_in_dir(&dir, &mut jdks);
    }
    jdks
}

struct GradleTarget {
    root: PathBuf,
    cache_dir: PathBuf,
    gradle: ide_build::GradleModel,
    build_dir: PathBuf,
    module_path: String,
    variant: String,
}

fn norm_path(path: &Path) -> PathBuf {
    ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn pick_gradle_for_module_dir<'a>(
    model: &'a ide_build::BuildModel,
    root: &Path,
    module_dir: &Path,
) -> Option<&'a ide_build::GradleModel> {
    if let Some(exact) = model.gradle_for_module(root, module_dir) {
        return Some(exact);
    }
    let norm_dir = norm_path(module_dir);
    model
        .gradle
        .iter()
        .filter(|g| norm_dir.starts_with(norm_path(&root.join(&g.dir))))
        .max_by_key(|g| norm_path(&root.join(&g.dir)).components().count())
}

fn scope_for_file(project: &Project, file_path: &Path) -> build_ops::workspace::Scope {
    let primary_norm = norm_path(&project.root);
    if let Ok(scope) = build_ops::workspace::scope_for(project, file_path)
        && (norm_path(&scope.root) != primary_norm || norm_path(file_path).starts_with(&primary_norm))
    {
        return scope;
    }

    let owner_root = project.root_of(file_path);
    let norm_owner = norm_path(&owner_root);
    if norm_owner != primary_norm {
        let cache = build_ops::workspace::cache_at(&project.root, &project.build_cache_dir(), &owner_root);
        let settings = project.settings.for_project(&owner_root).effective();
        return build_ops::workspace::Scope { root: owner_root, cache, settings };
    }

    build_ops::workspace::Scope {
        root: project.root.clone(),
        cache: project.build_cache_dir(),
        settings: project.settings.effective(),
    }
}

fn resolve_layout_context_for_project(project: &Project, file_path: &Path) -> ResolvedLayoutContext {
    let scope = scope_for_file(project, file_path);
    let reported =
        ide_build::reported_gradle_projects(&scope.root, &scope.cache, &scope.settings.languages.java.gradle);
    resolve_layout_context(&scope.root, &reported, &scope.settings.languages.android.build_variants, file_path)
}

fn find_gradle_target(project: &Project, file_path: &Path, ctx: &ResolvedLayoutContext) -> Option<GradleTarget> {
    let scope = scope_for_file(project, file_path);
    let module_dir = ctx.module_dir.as_deref();
    let scope_norm = norm_path(&scope.root);

    let scope_model = build_ops::load(&scope.root, &scope.cache, &scope.settings);

    let dir_match = module_dir.and_then(|dir| pick_gradle_for_module_dir(&scope_model, &scope.root, dir));

    let (effective_root, effective_cache, effective_settings, chosen_gradle) = if let Some(found) = dir_match {
        (scope.root, scope.cache, scope.settings, found.clone())
    } else {
        // Check whether the file lives inside an external sibling Gradle repo outside `scope.root`.
        let external_root = module_dir
            .and_then(find_enclosing_gradle_root)
            .or_else(|| find_enclosing_gradle_root(file_path))
            .filter(|r| norm_path(r) != scope_norm);

        if let Some(ext_root) = external_root {
            let ext_cache = build_ops::workspace::cache_at(&project.root, &project.build_cache_dir(), &ext_root);
            let ext_settings = project.settings.for_project(&ext_root).effective();
            let ext_model = build_ops::load(&ext_root, &ext_cache, &ext_settings);
            let chosen = module_dir
                .and_then(|dir| pick_gradle_for_module_dir(&ext_model, &ext_root, dir))
                .or_else(|| {
                    ctx.module_path
                        .as_deref()
                        .and_then(|mp| ext_model.gradle.iter().find(|g| g.projects.iter().any(|p| p.path == mp)))
                })
                .or_else(|| ext_model.gradle.first())?
                .clone();
            (ext_root, ext_cache, ext_settings, chosen)
        } else {
            let can_fallback_to_scope_first = module_dir.is_none_or(|d| norm_path(d).starts_with(&scope_norm));
            let chosen = ctx
                .module_path
                .as_deref()
                .and_then(|mp| scope_model.gradle.iter().find(|g| g.projects.iter().any(|p| p.path == mp)))
                .or_else(|| can_fallback_to_scope_first.then(|| scope_model.gradle.first()).flatten())?
                .clone();
            (scope.root, scope.cache, scope.settings, chosen)
        }
    };

    let build_dir = effective_root.join(&chosen_gradle.dir);
    let module_path = ctx
        .module_path
        .clone()
        .or_else(|| {
            let dir = module_dir?;
            let norm_dir = norm_path(dir);
            chosen_gradle
                .projects
                .iter()
                .find(|p| norm_path(&effective_root.join(&p.dir)) == norm_dir)
                .map(|p| p.path.clone())
        })
        .or_else(|| module_dir.and_then(|dir| derive_gradle_module_path(&build_dir, dir)))
        .unwrap_or_else(|| {
            chosen_gradle
                .projects
                .iter()
                .find(|p| p.path == ":app")
                .map(|p| p.path.clone())
                .unwrap_or_else(|| ":".into())
        });

    let variant = ctx
        .variant
        .clone()
        .or_else(|| effective_settings.languages.android.build_variants.get(&module_path).cloned())
        .unwrap_or_else(|| "debug".into());

    Some(GradleTarget {
        root: effective_root,
        cache_dir: effective_cache,
        gradle: chosen_gradle,
        build_dir,
        module_path,
        variant,
    })
}

fn dir_has_class_files(dirs: &[PathBuf]) -> bool {
    fn walk(dir: &Path) -> bool {
        let Ok(entries) = std::fs::read_dir(dir) else { return false };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                if walk(&path) {
                    return true;
                }
            } else if ft.is_file() && path.extension().is_some_and(|e| e == "class") {
                return true;
            }
        }
        false
    }
    dirs.iter().any(|d| d.is_dir() && walk(d))
}

/// Resolves (from cache or Gradle `preview-model.gradle`) external AAR `res/`, `merged_assets`,
/// compiled `classDirs`, full classpath, and `hasUiTooling`.
///
/// Returns `(Option<PreviewGradleModel>, did_compile)`.
fn resolve_gradle_preview_model(
    project: &Project,
    file_path: &Path,
    ctx: &ResolvedLayoutContext,
    compile: bool,
    require_compiled_classes: bool,
    cancel: &CancellationToken,
) -> IdeResult<(Option<PreviewGradleModel>, bool)> {
    let Some(target) = find_gradle_target(project, file_path, ctx) else {
        return Ok((None, false));
    };
    let cached = load_cached_preview_model(
        &target.root,
        &target.cache_dir,
        &target.gradle,
        &target.module_path,
        &target.variant,
    );

    if !compile
        && let Some(ref model) = cached
        && (!require_compiled_classes || dir_has_class_files(&model.class_dirs))
    {
        return Ok((cached, false));
    }

    let offline = false;
    let make_req = |should_compile: bool| PreviewModelRequest {
        project_root: &target.root,
        build_dir: &target.build_dir,
        cache_dir: &target.cache_dir,
        gradle_command: &target.gradle.command,
        env: &target.gradle.env,
        module_path: &target.module_path,
        variant: &target.variant,
        compile: should_compile,
        offline,
        gradle_model: Some(&target.gradle),
    };

    let run_fast_compile = |model: &PreviewGradleModel| -> IdeResult<bool> {
        let req = make_req(true);
        compile_preview_module(&req, model, cancel, &|msg| {
            tracing::debug!(target: "ide_host::android_preview", "{msg}");
        })
    };

    let run_extract = |should_compile: bool| -> IdeResult<PreviewGradleModel> {
        let req = make_req(should_compile);
        extract_preview_model(&req, cancel, &|msg| {
            tracing::debug!(target: "ide_host::android_preview", "{msg}");
        })
    };

    if compile {
        if let Some(model) = cached
            && !model.class_dirs.is_empty()
            && run_fast_compile(&model)?
            && (!require_compiled_classes || dir_has_class_files(&model.class_dirs))
        {
            return Ok((Some(model), true));
        }
        let extracted = run_extract(true)?;
        return Ok((Some(extracted), true));
    }

    let extracted = run_extract(false)?;
    if require_compiled_classes && !dir_has_class_files(&extracted.class_dirs) {
        // First open of an uncompiled Compose project: compile once so ASM can discover @Preview entries.
        let compiled = run_extract(true)?;
        return Ok((Some(compiled), true));
    }
    Ok((Some(extracted), false))
}

/// If a subproject (e.g. a KMP feature module) omitted `ui-tooling` on its own runtime classpath,
/// borrow the standard `ui-tooling*.jar` already resolved by a sibling module in the same Gradle build.
fn apply_sibling_ui_tooling_fallback(project: &Project, file_path: &Path, ctx: &mut ResolvedLayoutContext) {
    if ctx.has_ui_tooling != Some(false) {
        return;
    }
    let Some(target) = find_gradle_target(project, file_path, ctx) else {
        return;
    };
    let fallback_jars = find_cached_ui_tooling_jars(&target.cache_dir, &target.gradle.dir);
    if fallback_jars.is_empty() {
        return;
    }
    for jar in fallback_jars {
        if !ctx.classpath.contains(&jar) {
            ctx.classpath.push(jar);
        }
    }
    ctx.has_ui_tooling = Some(true);
}

/// Prepends a Fast Preview single-file overlay directory so `ProjectClassLoader` and
/// `PreviewCache` prefer the freshly compiled `.class` files ahead of module outputs.
fn apply_overlay_dir(ctx: &mut ResolvedLayoutContext, overlay_dir: Option<PathBuf>) {
    let Some(dir) = overlay_dir else {
        return;
    };
    if !dir.is_dir() {
        return;
    }
    ctx.class_dirs.retain(|d| d != &dir);
    ctx.class_dirs.insert(0, dir.clone());
    ctx.classpath.retain(|d| d != &dir);
    ctx.classpath.insert(0, dir);
}

/// Resolves the Compose preview model for `file_path`, attempting a single-file Fast Preview
/// compilation via public `K2JVMCompiler` before falling back to Gradle incremental compile.
fn resolve_compose_preview_model_for_file(
    project: &Project,
    ctx: &ResolvedLayoutContext,
    file_path: &Path,
    compile: bool,
    helper_jar: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<(Option<PreviewGradleModel>, Option<PathBuf>, bool)> {
    let is_kt = file_path.extension().is_some_and(|e| e.eq_ignore_ascii_case("kt"));
    if is_kt && let Some(target) = find_gradle_target(project, file_path, ctx) {
        let cache_dir = &target.cache_dir;
        if let Some(cached) =
            load_cached_preview_model(&target.root, cache_dir, &target.gradle, &target.module_path, &target.variant)
            && dir_has_class_files(&cached.class_dirs)
        {
            if compile && cached.kotlin_fast_compile.is_some() {
                let req = PreviewModelRequest {
                    project_root: &target.root,
                    build_dir: &target.build_dir,
                    cache_dir,
                    gradle_command: &target.gradle.command,
                    env: &target.gradle.env,
                    module_path: &target.module_path,
                    variant: &target.variant,
                    compile: true,
                    offline: false,
                    gradle_model: Some(&target.gradle),
                };
                match fast_compile_kotlin_file(&req, &cached, file_path, helper_jar, cancel, &|msg| {
                    tracing::debug!(target: "ide_host::android_preview", "{msg}");
                })? {
                    FastCompileOutcome::Compiled(overlay_dir) => {
                        return Ok((Some(cached), Some(overlay_dir), true));
                    }
                    FastCompileOutcome::FallbackToGradle(reason) => {
                        tracing::debug!(
                            target: "ide_host::android_preview",
                            file = %file_path.display(),
                            "Fast Preview single-file compile fell back to Gradle: {reason}"
                        );
                    }
                }
            } else if !compile {
                let overlay_dir = fast_compile_overlay_dir(
                    cache_dir,
                    &target.gradle.dir,
                    &target.module_path,
                    &target.variant,
                    file_path,
                );
                let active_overlay =
                    if dir_has_class_files(std::slice::from_ref(&overlay_dir)) { Some(overlay_dir) } else { None };
                return Ok((Some(cached), active_overlay, false));
            }
        }
    }

    let (model, did_compile) = resolve_gradle_preview_model(project, file_path, ctx, compile, true, cancel)?;
    Ok((model, None, did_compile))
}

fn build_status(data_dir: &Path, project: Option<&Project>, file_path: Option<PathBuf>) -> AndroidPreviewStatus {
    let platform = Platform::current();
    let required_arch = required_jvm_arch(platform);
    let windows_arm64 = platform.os == Os::Windows && platform.arch == Arch::Arm64;

    let engine_installed = installed_engine(data_dir, platform).is_some();
    let jdks = collect_preview_jdks(data_dir);
    let jdk_res = resolve_jdk(&jdks, platform, None);
    let (jdk_ready, jdk_home, jdk_major, jdk_arch, jdk_error) = match jdk_res {
        Ok(resolved) => (
            true,
            Some(IpcPath::from(resolved.home)),
            Some(resolved.major),
            Some(arch_label(resolved.arch).to_owned()),
            None,
        ),
        Err(err) => (false, None, None, None, Some(err.message)),
    };

    let cache_stats = PreviewCache::stats(data_dir);
    let trusted = project.is_none_or(|p| p.trusted.load(Ordering::Acquire));
    let worker_running = project.is_some_and(|p| p.android_preview.is_running());

    let has_compose_preview = file_path.as_deref().is_some_and(detect_compose_preview_in_file);

    let (default_theme, res_dirs, module_path, variant, has_ui_tooling) = match (project, file_path) {
        (Some(p), Some(path)) => {
            let ctx = resolve_layout_context_for_project(p, &path);
            let cached_ui_tooling = find_gradle_target(p, &path, &ctx).and_then(|target| {
                load_cached_preview_model(
                    &target.root,
                    &target.cache_dir,
                    &target.gradle,
                    &target.module_path,
                    &target.variant,
                )
                .map(|m| m.has_ui_tooling)
            });
            (
                Some(ctx.default_theme),
                ctx.res_dirs.into_iter().map(IpcPath::from).collect(),
                ctx.module_path,
                ctx.variant,
                cached_ui_tooling,
            )
        }
        _ => (None, Vec::new(), None, None, None),
    };

    AndroidPreviewStatus {
        engine_installed,
        engine_version: ENGINE_VERSION.to_owned(),
        engine_dir: engine_dir(data_dir).into(),
        estimated_download_bytes: estimated_download_bytes(),
        jdk_ready,
        jdk_home,
        jdk_major,
        jdk_arch,
        jdk_error,
        min_java: MIN_PREVIEW_JAVA,
        required_arch: arch_label(required_arch).to_owned(),
        windows_arm64,
        cache_files: cache_stats.files,
        cache_bytes: cache_stats.bytes,
        worker_running,
        trusted,
        default_theme,
        res_dirs,
        module_path,
        variant,
        has_compose_preview,
        has_ui_tooling,
    }
}

/// Read-only status of the Android preview engine, JDK 21+ availability, cache, and optional layout/Compose context.
#[command(trust = always)]
pub async fn android_preview_status(
    host: &Host,
    window: &str,
    file_path: Option<PathBuf>,
) -> IdeResult<AndroidPreviewStatus> {
    host.apply_added_jdks();
    let data_dir = host.local_data_dir.clone();
    let project: Option<Arc<Project>> = host.project(window).ok();
    blocking(move || Ok(build_status(&data_dir, project.as_deref(), file_path))).await
}

/// Downloads and verifies the pinned layoutlib preview engine (~188 MiB) into `<local_data>/android-preview/engine/<version>/`.
///
/// Requires a trusted project (or Settings outside a restricted project); stops all running preview
/// workers before modifying engine files on disk. Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn android_preview_install_engine(
    host: &Host,
    window: &str,
    reinstall: bool,
    request: RequestId,
    on_event: Channel<InstallEvent>,
) -> IdeResult<AndroidPreviewStatus> {
    host.require_trust(window)?;
    host.apply_added_jdks();
    let data_dir = host.local_data_dir.clone();
    let project: Option<Arc<Project>> = host.project(window).ok();
    let downloads = match &project {
        Some(project) => project.settings.effective().tool_downloads,
        None => host.global_settings.effective().tool_downloads,
    };

    // Release native DLL / jar locks on Windows before reinstalling or updating.
    for p in host.projects() {
        p.android_preview.stop();
    }

    let cancel = host.begin_request(request);
    let result = blocking(move || {
        if reinstall {
            uninstall_engine(&data_dir)?;
        }
        install_engine(&data_dir, &downloads, Platform::current(), &cancel, &|event| {
            let _ = on_event.send(event);
        })?;
        Ok(build_status(&data_dir, project.as_deref(), None))
    })
    .await;
    host.end_request(request);
    result
}

/// Downloads an Eclipse Temurin JDK 21 matching the architecture required by Android Preview
/// (strictly x64 on Windows ARM64, native architecture elsewhere). Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn android_preview_download_jdk(
    host: &Host,
    window: &str,
    request: RequestId,
    on_event: Channel<InstallEvent>,
) -> IdeResult<AndroidPreviewStatus> {
    host.require_trust(window)?;
    host.apply_added_jdks();
    let data_dir = host.local_data_dir.clone();
    let project: Option<Arc<Project>> = host.project(window).ok();
    let downloads = match &project {
        Some(project) => project.settings.effective().tool_downloads,
        None => host.global_settings.effective().tool_downloads,
    };
    let current = Platform::current();
    let target_platform = Platform { os: current.os, arch: required_jvm_arch(current) };
    let location = if current.os == Os::Windows && current.arch == Arch::Arm64 {
        Some(preview_x64_jdks_dir(&data_dir))
    } else {
        None
    };

    let cancel = host.begin_request(request);
    let result = blocking(move || {
        let tools =
            Tools::with_paths(ide_tools::tools_dir(&data_dir), ide_core::tool_path::search_path(), target_platform)
                .with_downloads(downloads);
        tools.download_jdk(ide_tools::jdk::TEMURIN, MIN_PREVIEW_JAVA, location.as_deref(), &cancel, &|event| {
            let _ = on_event.send(event);
        })?;
        if let Some(dir) = &location {
            add_jdk_root(dir);
        }
        rescan_jdks();
        Ok(build_status(&data_dir, project.as_deref(), None))
    })
    .await;
    host.end_request(request);
    result
}

/// Parses Compose `ImageVector.Builder` Kotlin files and Android `<vector>` drawable XML files
/// into standalone SVG previews in pure Rust (zero Gradle or JVM required).
#[command(trust = always)]
pub async fn android_preview_image_vectors(
    host: &Host,
    window: &str,
    file_path: PathBuf,
) -> IdeResult<Vec<ParsedImageVector>> {
    let _ = (host, window);
    blocking(move || Ok(parse_image_vectors_in_file(&file_path))).await
}

/// Clears all cached Android layout preview PNGs and returns how many files/bytes were removed.
#[command(trust = trusted)]
pub async fn android_preview_clear_cache(host: &Host, window: &str) -> IdeResult<CacheStats> {
    host.require_trust(window)?;
    let data_dir = host.local_data_dir.clone();
    blocking(move || PreviewCache::clear_all(&data_dir)).await
}

/// Discovers Jetpack Compose `@Preview` functions (including Multipreview expansions and `@file:JvmName`)
/// in a Kotlin file in pure Rust without spawning a JVM worker: falls back to source scanning before
/// the first compile and scans compiled `.class` bytecode directly once class outputs exist.
#[command(trust = trusted)]
pub async fn android_preview_list_previews(
    host: &Host,
    window: &str,
    request: RequestId,
    req: AndroidPreviewListRequest,
) -> IdeResult<AndroidPreviewListResult> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let data_dir = host.local_data_dir.clone();
    host.apply_added_jdks();
    let cancel = host.begin_project_request(window, request);

    let result = blocking(move || {
        let platform = Platform::current();
        let _engine = installed_engine(&data_dir, platform).ok_or_else(|| {
            IdeError::unavailable("Android preview engine is not installed. Download it to preview Compose.")
        })?;

        let mut ctx = resolve_layout_context_for_project(&project, &req.file_path);

        let helper_jar = req.compile.then(|| ide_sdk::java::android_preview_jar(&data_dir)).flatten();
        let (gradle_model, overlay_dir, compiled) = resolve_compose_preview_model_for_file(
            &project,
            &ctx,
            &req.file_path,
            req.compile,
            helper_jar.as_deref(),
            &cancel,
        )?;
        if let Some(gm) = gradle_model.as_ref() {
            ctx.apply_gradle_preview_model(gm);
            apply_sibling_ui_tooling_fallback(&project, &req.file_path, &mut ctx);
            apply_overlay_dir(&mut ctx, overlay_dir);
        }

        let has_ui_tooling = ctx.has_ui_tooling.unwrap_or(false);
        if ctx.class_dirs.is_empty() {
            let source_previews = scan_compose_previews_in_source(&req.file_path);
            return Ok(AndroidPreviewListResult {
                previews: source_previews,
                has_ui_tooling,
                module_path: ctx.module_path,
                variant: ctx.variant,
                compiled,
            });
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }

        let expected_package = std::fs::read_to_string(&req.file_path).ok().and_then(|s| parse_kotlin_package(&s));
        let mut previews =
            scan_compose_previews(&ctx.class_dirs, &ctx.classpath, Some(&req.file_path), expected_package.as_deref())?;
        if previews.is_empty() && !req.compile {
            previews = scan_compose_previews_in_source(&req.file_path);
        }

        Ok(AndroidPreviewListResult {
            previews,
            has_ui_tooling,
            module_path: ctx.module_path,
            variant: ctx.variant,
            compiled,
        })
    })
    .await;

    host.end_request(request);
    result
}

/// Renders an Android XML layout file or Compose `@Preview` function to a content-addressed PNG
/// via the project's resident JVM worker.
///
/// Requires a trusted project. Cancelling `request` immediately kills the worker process tree
/// so the next render starts fresh.
#[command(trust = trusted)]
pub async fn android_preview_render(
    host: &Host,
    window: &str,
    request: RequestId,
    req: AndroidPreviewRenderRequest,
) -> IdeResult<AndroidPreviewRenderResult> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let data_dir = host.local_data_dir.clone();
    host.apply_added_jdks();
    let cancel = host.begin_project_request(window, request);

    let result = blocking(move || {
        let started = Instant::now();
        let platform = Platform::current();
        let engine = installed_engine(&data_dir, platform).ok_or_else(|| {
            IdeError::unavailable("Android preview engine is not installed. Download it to preview layouts.")
        })?;

        let jdks = collect_preview_jdks(&data_dir);
        let jdk = resolve_jdk(&jdks, platform, None)?;

        let helper_jar = ide_sdk::java::android_preview_jar(&data_dir)
            .ok_or_else(|| IdeError::internal("Failed to extract embedded Android preview helper jar."))?;

        let mut ctx = resolve_layout_context_for_project(&project, &req.file_path);

        match req.kind {
            AndroidPreviewKind::Xml => {
                // Best-effort external AAR res/merged_assets/classpath from Gradle.
                // When `req.compile` is explicitly requested (e.g. Build & Refresh), surface Gradle errors.
                let mut gradle_classpath_note: Option<String> = None;
                let mut compiled = false;
                match resolve_gradle_preview_model(&project, &req.file_path, &ctx, req.compile, false, &cancel) {
                    Ok((Some(gm), did_compile)) => {
                        compiled = did_compile;
                        ctx.apply_gradle_preview_model(&gm);
                    }
                    Ok((None, _)) => {}
                    Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled || req.compile => return Err(e),
                    Err(e) => {
                        tracing::debug!(
                            target: "ide_host::android_preview",
                            error = %e.message,
                            "continuing XML preview without Gradle AAR model"
                        );
                        gradle_classpath_note = Some(format!(
                            "Preview classpath was not loaded from Gradle ({}). Custom View and AndroidX classes may render as placeholders until the module builds.",
                            e.message
                        ));
                    }
                }

                let resolved_theme = req
                    .theme
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("auto"))
                    .map(str::to_owned)
                    .unwrap_or_else(|| ctx.default_theme.clone());

                let config = RenderConfig {
                    width_px: req.width_px.clamp(64, 4096),
                    height_px: req.height_px.clamp(64, 4096),
                    density: req.density.clamp(120, 640),
                    night: req.night,
                    locale: if req.locale.trim().is_empty() {
                        "en-US".to_owned()
                    } else {
                        req.locale.trim().to_owned()
                    },
                    theme: resolved_theme.clone(),
                    api_level: if req.api_level == 0 { 35 } else { req.api_level },
                };

                let cp_fp = PreviewCache::fingerprint_classpath(&ctx.class_dirs, &ctx.classpath);
                let cache = PreviewCache::for_project(&data_dir, &project.root);
                let key = PreviewCache::compute_xml_key(
                    ENGINE_VERSION,
                    &req.file_path,
                    &ctx.res_dirs,
                    &ctx.aar_res_dirs,
                    &ctx.asset_dirs,
                    &ctx.manifest_paths,
                    &cp_fp,
                    &config,
                )?;

                if !req.force
                    && !req.compile
                    && let Some(hit) = cache.lookup(&key)
                {
                    let mut diagnostics = hit.meta.diagnostics;
                    if let Some(note) = gradle_classpath_note.take()
                        && diagnostics.iter().any(|d| d.code == "MISSING_CLASS")
                    {
                        diagnostics.push(PreviewDiagnostic {
                            level: "info".to_owned(),
                            code: "GRADLE_CLASSPATH".to_owned(),
                            message: note,
                        });
                    }
                    return Ok(AndroidPreviewRenderResult {
                        png_path: hit.png_path.into(),
                        version: key,
                        width: hit.meta.width,
                        height: hit.meta.height,
                        diagnostics,
                        cached: true,
                        resolved_theme,
                        module_path: ctx.module_path,
                        variant: ctx.variant,
                        has_ui_tooling: ctx.has_ui_tooling,
                    });
                }

                cache.ensure_dir()?;
                let out_png = cache.path_for(&key);
                let spec = WorkerLaunchSpec {
                    java: jdk.java,
                    helper_jar,
                    engine_dir: engine.root,
                    res_dirs: ctx.res_dirs,
                    aar_res_dirs: ctx.aar_res_dirs,
                    asset_dirs: ctx.asset_dirs,
                    classpath: ctx.classpath,
                    classpath_fingerprint: cp_fp,
                    application_id: ctx.application_id,
                };

                let rendered = project.android_preview.render_xml(
                    &spec,
                    &req.file_path,
                    &out_png,
                    &config,
                    req.force || req.compile,
                    &cancel,
                )?;
                let meta = CacheMeta {
                    width: rendered.width,
                    height: rendered.height,
                    diagnostics: rendered.diagnostics.clone(),
                };
                let _ = cache.write_meta(&key, &meta);
                cache.prune(DEFAULT_MAX_CACHED_PNGS);

                let mut diagnostics = rendered.diagnostics;
                if let Some(note) = gradle_classpath_note
                    && diagnostics.iter().any(|d| d.code == "MISSING_CLASS")
                {
                    diagnostics.push(PreviewDiagnostic {
                        level: "info".to_owned(),
                        code: "GRADLE_CLASSPATH".to_owned(),
                        message: note,
                    });
                }

                let version = if req.force || req.compile || compiled {
                    format!("{key}-{}", FORCED_RENDER_SEQ.fetch_add(1, Ordering::Relaxed))
                } else {
                    key
                };

                Ok(AndroidPreviewRenderResult {
                    png_path: rendered.png_path.into(),
                    version,
                    width: rendered.width,
                    height: rendered.height,
                    diagnostics,
                    cached: false,
                    resolved_theme,
                    module_path: ctx.module_path,
                    variant: ctx.variant,
                    has_ui_tooling: ctx.has_ui_tooling,
                })
            }
            AndroidPreviewKind::Compose => {
                let fqcn = req
                    .fqcn
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| IdeError::invalid("Compose preview render requires `fqcn`."))?;
                let method = req
                    .method
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| IdeError::invalid("Compose preview render requires `method`."))?;

                let (gradle_model, overlay_dir, compiled) = resolve_compose_preview_model_for_file(
                    &project,
                    &ctx,
                    &req.file_path,
                    req.compile,
                    Some(helper_jar.as_path()),
                    &cancel,
                )?;
                if let Some(gm) = gradle_model.as_ref() {
                    ctx.apply_gradle_preview_model(gm);
                    apply_sibling_ui_tooling_fallback(&project, &req.file_path, &mut ctx);
                    apply_overlay_dir(&mut ctx, overlay_dir);
                }

                if ctx.has_ui_tooling == Some(false) {
                    return Err(IdeError::unavailable(
                        "MISSING_UI_TOOLING: Add `debugImplementation(\"androidx.compose.ui:ui-tooling\")` to this module to render Jetpack Compose previews.",
                    ));
                }

                let explicit_theme = req
                    .theme
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("auto"))
                    .map(str::to_owned);
                let resolved_theme = explicit_theme.clone().unwrap_or_else(|| {
                    if req.night {
                        "@android:style/Theme.Material.NoActionBar".to_owned()
                    } else {
                        "@android:style/Theme.Material.Light.NoActionBar".to_owned()
                    }
                });

                let compose_cfg = ComposeRenderConfig {
                    width_dp: req.width_dp.filter(|&w| w > 0).map(|w| w.clamp(32, 2048)),
                    height_dp: req.height_dp.filter(|&h| h > 0).map(|h| h.clamp(32, 4096)),
                    density: req.density.clamp(120, 640),
                    night: req.night,
                    locale: if req.locale.trim().is_empty() {
                        "en-US".to_owned()
                    } else {
                        req.locale.trim().to_owned()
                    },
                    font_scale: req.font_scale.filter(|f| f.is_finite() && *f > 0.0).unwrap_or(1.0).clamp(0.5, 3.0),
                    show_background: req.show_background.unwrap_or(true),
                    background_color: req
                        .background_color
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                    show_system_ui: req.show_system_ui.unwrap_or(false),
                    wallpaper: req.wallpaper.unwrap_or(-1),
                    device: req.device.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned),
                    theme: explicit_theme,
                    api_level: if req.api_level == 0 { 35 } else { req.api_level },
                    preview_wrapper_provider: req
                        .preview_wrapper_provider
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                    parameter_provider: req
                        .parameter_provider
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                    parameter_provider_index: req.parameter_provider_index.unwrap_or(0),
                };

                let cp_fp = PreviewCache::fingerprint_classpath(&ctx.class_dirs, &ctx.classpath);
                let cache = PreviewCache::for_project(&data_dir, &project.root);
                let key = PreviewCache::compute_compose_key(
                    ENGINE_VERSION,
                    fqcn,
                    method,
                    &ctx.res_dirs,
                    &ctx.aar_res_dirs,
                    &ctx.asset_dirs,
                    &ctx.manifest_paths,
                    &cp_fp,
                    &compose_cfg,
                )?;

                if !req.force
                    && !compiled
                    && let Some(hit) = cache.lookup(&key)
                {
                    return Ok(AndroidPreviewRenderResult {
                        png_path: hit.png_path.into(),
                        version: key,
                        width: hit.meta.width,
                        height: hit.meta.height,
                        diagnostics: hit.meta.diagnostics,
                        cached: true,
                        resolved_theme,
                        module_path: ctx.module_path,
                        variant: ctx.variant,
                        has_ui_tooling: ctx.has_ui_tooling,
                    });
                }

                cache.ensure_dir()?;
                let out_png = cache.path_for(&key);
                let spec = WorkerLaunchSpec {
                    java: jdk.java,
                    helper_jar,
                    engine_dir: engine.root,
                    res_dirs: ctx.res_dirs,
                    aar_res_dirs: ctx.aar_res_dirs,
                    asset_dirs: ctx.asset_dirs,
                    classpath: ctx.classpath,
                    classpath_fingerprint: cp_fp,
                    application_id: ctx.application_id,
                };

                // Enforce the 60s Compose timeout budget (compile + render), keeping a floor for render itself.
                let elapsed = started.elapsed();
                let remaining = COMPOSE_RENDER_TIMEOUT.saturating_sub(elapsed).max(XML_RENDER_TIMEOUT);
                let rendered = project.android_preview.render_compose(
                    &spec,
                    fqcn,
                    method,
                    &out_png,
                    &compose_cfg,
                    remaining,
                    req.force || req.compile,
                    &cancel,
                )?;
                let meta = CacheMeta {
                    width: rendered.width,
                    height: rendered.height,
                    diagnostics: rendered.diagnostics.clone(),
                };
                let _ = cache.write_meta(&key, &meta);
                cache.prune(DEFAULT_MAX_CACHED_PNGS);

                let version = if req.force || compiled {
                    format!("{key}-{}", FORCED_RENDER_SEQ.fetch_add(1, Ordering::Relaxed))
                } else {
                    key
                };

                Ok(AndroidPreviewRenderResult {
                    png_path: rendered.png_path.into(),
                    version,
                    width: rendered.width,
                    height: rendered.height,
                    diagnostics: rendered.diagnostics,
                    cached: false,
                    resolved_theme,
                    module_path: ctx.module_path,
                    variant: ctx.variant,
                    has_ui_tooling: ctx.has_ui_tooling,
                })
            }
        }
    })
    .await;

    host.end_request(request);
    result
}

ide_command::domain!(
    android_preview:
    android_preview_clear_cache,
    android_preview_download_jdk,
    android_preview_image_vectors,
    android_preview_install_engine,
    android_preview_list_previews,
    android_preview_render,
    android_preview_status,
);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;
    use ide_core::error::ErrorKind;

    #[tokio::test]
    async fn untrusted_project_reports_status_but_rejects_render_and_install() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("android-app");
        let layout = root.join("app/src/main/res/layout/activity_main.xml");
        std::fs::create_dir_all(layout.parent().unwrap()).unwrap();
        std::fs::write(&layout, "<TextView/>").unwrap();
        std::fs::write(
            root.join("app/src/main/AndroidManifest.xml"),
            r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:theme="@android:style/Theme.Material.Light" />
</manifest>"#,
        )
        .unwrap();

        let compose_kt = root.join("app/src/main/kotlin/com/example/MainActivity.kt");
        std::fs::create_dir_all(compose_kt.parent().unwrap()).unwrap();
        std::fs::write(
            &compose_kt,
            "package com.example\nimport androidx.compose.ui.tooling.preview.Preview\n@Preview fun Greeting() {}\n",
        )
        .unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &root).unwrap();

        let status = android_preview_status(&host, "main", Some(layout.clone())).await.unwrap();
        assert!(!status.trusted);
        assert!(!status.engine_installed);
        assert!(!status.has_compose_preview);
        assert_eq!(status.min_java, MIN_PREVIEW_JAVA);
        assert_eq!(status.default_theme.as_deref(), Some("@android:style/Theme.Material.Light"));
        assert_eq!(status.res_dirs.len(), 1);

        let kt_status = android_preview_status(&host, "main", Some(compose_kt.clone())).await.unwrap();
        assert!(kt_status.has_compose_preview);

        let err = android_preview_render(
            &host,
            "main",
            RequestId(1),
            AndroidPreviewRenderRequest {
                file_path: layout,
                kind: AndroidPreviewKind::Xml,
                width_px: 1080,
                height_px: 2400,
                density: 420,
                night: false,
                locale: "en-US".into(),
                theme: None,
                api_level: 35,
                force: false,
                fqcn: None,
                method: None,
                width_dp: None,
                height_dp: None,
                font_scale: None,
                show_background: None,
                background_color: None,
                show_system_ui: None,
                wallpaper: None,
                device: None,
                preview_wrapper_provider: None,
                parameter_provider: None,
                parameter_provider_index: None,
                compile: false,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.kind, ErrorKind::Unavailable);

        let list_err = android_preview_list_previews(
            &host,
            "main",
            RequestId(2),
            AndroidPreviewListRequest { file_path: compose_kt, compile: false },
        )
        .await
        .unwrap_err();
        assert_eq!(list_err.kind, ErrorKind::Unavailable);

        let install_err =
            android_preview_install_engine(&host, "main", false, RequestId(3), Channel::new(|_| {})).await.unwrap_err();
        assert_eq!(install_err.kind, ErrorKind::Unavailable);
    }

    #[tokio::test]
    async fn find_gradle_target_derives_library_subproject_path_without_app_or_sync() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("library-suite");
        let feature_dir = root.join("featureLib");
        let layout = feature_dir.join("src/main/res/layout/fragment_list.xml");
        std::fs::create_dir_all(layout.parent().unwrap()).unwrap();
        // Dynamic/unsynced settings.gradle where static parser sees only root ":" and no ":app".
        std::fs::write(root.join("settings.gradle"), "// dynamically included modules\n").unwrap();
        std::fs::write(feature_dir.join("build.gradle"), "apply plugin: 'com.android.library'\n").unwrap();
        std::fs::write(&layout, "<FrameLayout/>").unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &root).unwrap();
        let project = host.project("main").unwrap();
        let ctx = resolve_layout_context_for_project(&project, &layout);

        let target = find_gradle_target(&project, &layout, &ctx).expect("gradle target");
        assert_eq!(norm_path(&target.build_dir), root);
        assert_eq!(target.module_path, ":featureLib");
    }

    #[tokio::test]
    async fn find_gradle_target_resolves_external_sibling_gradle_repo_without_colliding_on_app_name() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let primary_root = base.join("host-repo");
        let sibling_root = base.join("feature-repo");
        let primary_app = primary_root.join("app");
        let sibling_app = sibling_root.join("app");
        let layout = sibling_app.join("src/main/res/layout/fragment_feed.xml");

        std::fs::create_dir_all(&primary_app).unwrap();
        std::fs::create_dir_all(layout.parent().unwrap()).unwrap();
        std::fs::write(primary_root.join("settings.gradle"), "include ':app'\n").unwrap();
        std::fs::write(primary_app.join("build.gradle"), "apply plugin: 'com.android.application'\n").unwrap();
        std::fs::write(sibling_root.join("settings.gradle"), "include ':app'\n").unwrap();
        std::fs::write(sibling_app.join("build.gradle"), "apply plugin: 'com.android.library'\n").unwrap();
        std::fs::write(&layout, "<FrameLayout/>").unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &primary_root).unwrap();
        let project = host.project("main").unwrap();
        let mut ctx = resolve_layout_context_for_project(&project, &layout);
        // Even when `module_path` collides with primary repo's `:app`, directory ownership must pick `sibling_root`.
        ctx.module_path = Some(":app".into());

        let target = find_gradle_target(&project, &layout, &ctx).expect("external gradle target");
        assert_eq!(norm_path(&target.root), sibling_root);
        assert_eq!(norm_path(&target.build_dir), sibling_root);
        assert_eq!(target.module_path, ":app");
        assert_eq!(
            target.cache_dir,
            build_ops::workspace::cache_at(&project.root, &project.build_cache_dir(), &sibling_root)
        );
    }
}
