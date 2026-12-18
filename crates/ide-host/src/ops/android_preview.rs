//! Android XML layout preview commands: status, verified engine installation,
//! x64/native JDK 21+ download, PNG cache management, and resident worker rendering.

use super::blocking;
use crate::ops::Channel;
use crate::{Host, Project};
use ide_android_preview::cache::{CacheMeta, CacheStats, DEFAULT_MAX_CACHED_PNGS, PreviewCache};
use ide_android_preview::engine::{
    ENGINE_VERSION, engine_dir, estimated_download_bytes, install_engine, installed_engine, required_jvm_arch,
    uninstall_engine,
};
use ide_android_preview::jdk::{MIN_PREVIEW_JAVA, resolve_jdk};
use ide_android_preview::res::resolve_layout_context;
use ide_android_preview::worker::{PreviewDiagnostic, RenderConfig, WorkerLaunchSpec};
use ide_command::command;
use ide_core::{IdeError, IdeResult, IpcPath, RequestId};
use ide_sdk::java::{Jdk, add_jdk_root, jdk_at, jdtls_jdks, rescan_jdks};
use ide_tools::platform::{Arch, Os, Platform};
use ide_tools::{InstallEvent, Tools};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

static FORCED_RENDER_SEQ: AtomicU64 = AtomicU64::new(1);

/// Snapshot of Android Layout Preview readiness (engine, JDK 21+, cache, trust, and optional file context).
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
}

/// Parameters for rendering an Android XML layout file to a cached PNG.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidPreviewRenderRequest {
    pub file_path: PathBuf,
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

    let (default_theme, res_dirs, module_path, variant) = match (project, file_path) {
        (Some(p), Some(path)) => {
            let settings = p.settings.effective();
            let reported =
                ide_build::reported_gradle_projects(&p.root, &p.build_cache_dir(), &settings.languages.java.gradle);
            let ctx = resolve_layout_context(&p.root, &reported, &settings.languages.android.build_variants, &path);
            (
                Some(ctx.default_theme),
                ctx.res_dirs.into_iter().map(IpcPath::from).collect(),
                ctx.module_path,
                ctx.variant,
            )
        }
        _ => (None, Vec::new(), None, None),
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
    }
}

/// Read-only status of the Android preview engine, JDK 21+ availability, cache, and optional layout context.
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

/// Clears all cached Android layout preview PNGs and returns how many files/bytes were removed.
#[command(trust = trusted)]
pub async fn android_preview_clear_cache(host: &Host, window: &str) -> IdeResult<CacheStats> {
    host.require_trust(window)?;
    let data_dir = host.local_data_dir.clone();
    blocking(move || PreviewCache::clear_all(&data_dir)).await
}

/// Renders an Android XML layout file to a content-addressed PNG via the project's resident JVM worker.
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
        let platform = Platform::current();
        let engine = installed_engine(&data_dir, platform).ok_or_else(|| {
            IdeError::unavailable("Android preview engine is not installed. Download it to preview layouts.")
        })?;

        let jdks = collect_preview_jdks(&data_dir);
        let jdk = resolve_jdk(&jdks, platform, None)?;

        let helper_jar = ide_sdk::java::android_preview_jar(&data_dir)
            .ok_or_else(|| IdeError::internal("Failed to extract embedded Android preview helper jar."))?;

        let settings = project.settings.effective();
        let reported = ide_build::reported_gradle_projects(
            &project.root,
            &project.build_cache_dir(),
            &settings.languages.java.gradle,
        );
        let ctx = resolve_layout_context(
            &project.root,
            &reported,
            &settings.languages.android.build_variants,
            &req.file_path,
        );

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
            locale: if req.locale.trim().is_empty() { "en-US".to_owned() } else { req.locale.trim().to_owned() },
            theme: resolved_theme.clone(),
            api_level: if req.api_level == 0 { 35 } else { req.api_level },
        };

        let cache = PreviewCache::for_project(&data_dir, &project.root);
        let key =
            PreviewCache::compute_key(ENGINE_VERSION, &req.file_path, &ctx.res_dirs, &ctx.manifest_paths, &config)?;

        if !req.force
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
            });
        }

        cache.ensure_dir()?;
        let out_png = cache.path_for(&key);
        let spec = WorkerLaunchSpec {
            java: jdk.java,
            helper_jar,
            engine_dir: engine.root,
            res_dirs: ctx.res_dirs,
            aar_res_dirs: Vec::new(),
            asset_dirs: ctx.asset_dirs,
            classpath: Vec::new(),
            application_id: ctx.application_id,
        };

        let rendered =
            project.android_preview.render_xml(&spec, &req.file_path, &out_png, &config, req.force, &cancel)?;
        let meta =
            CacheMeta { width: rendered.width, height: rendered.height, diagnostics: rendered.diagnostics.clone() };
        let _ = cache.write_meta(&key, &meta);
        cache.prune(DEFAULT_MAX_CACHED_PNGS);

        let version =
            if req.force { format!("{key}-{}", FORCED_RENDER_SEQ.fetch_add(1, Ordering::Relaxed)) } else { key };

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
        })
    })
    .await;

    host.end_request(request);
    result
}

ide_command::domain!(
    android_preview:
    android_preview_clear_cache,
    android_preview_download_jdk,
    android_preview_install_engine,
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
        let base = dunce::canonicalize(tmp.path()).unwrap();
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

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &root).unwrap();

        let status = android_preview_status(&host, "main", Some(layout.clone())).await.unwrap();
        assert!(!status.trusted);
        assert!(!status.engine_installed);
        assert_eq!(status.min_java, MIN_PREVIEW_JAVA);
        assert_eq!(status.default_theme.as_deref(), Some("@android:style/Theme.Material.Light"));
        assert_eq!(status.res_dirs.len(), 1);

        let err = android_preview_render(
            &host,
            "main",
            RequestId(1),
            AndroidPreviewRenderRequest {
                file_path: layout,
                width_px: 1080,
                height_px: 2400,
                density: 420,
                night: false,
                locale: "en-US".into(),
                theme: None,
                api_level: 35,
                force: false,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.kind, ErrorKind::Unavailable);

        let install_err =
            android_preview_install_engine(&host, "main", false, RequestId(2), Channel::new(|_| {})).await.unwrap_err();
        assert_eq!(install_err.kind, ErrorKind::Unavailable);
    }
}
