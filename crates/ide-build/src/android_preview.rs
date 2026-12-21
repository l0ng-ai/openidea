//! Gradle Android Preview model extraction (`preview-model.gradle`) queued on the
//! unified per-project build slot ([`crate::compile::with_build_slot`]) so preview
//! compilation and artifact resolution never collide with Gradle Sync, Build Project,
//! or Android App Run.

use crate::compile::with_build_slot;
use crate::gradle::{self, GradleModel};
use crate::process::{self, Output};
use crate::sync;
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Stdout prefix printed by `preview-model.gradle`.
pub const PREVIEW_MODEL_LINE: &str = "@openidea-preview-model\t";

const PREVIEW_MODEL_INIT_SCRIPT: &str = include_str!("preview-model.gradle");
const PREVIEW_MODEL_CACHE_VERSION: u32 = 2;

/// Resolved Gradle build artifacts for Android XML and Jetpack Compose preview rendering.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewGradleModel {
    pub project_path: String,
    pub variant: String,
    #[serde(default)]
    pub class_dirs: Vec<PathBuf>,
    #[serde(default)]
    pub r_class_jars: Vec<PathBuf>,
    #[serde(default)]
    pub classpath: Vec<PathBuf>,
    #[serde(default)]
    pub aar_res_dirs: Vec<PathBuf>,
    #[serde(default)]
    pub merged_assets_dirs: Vec<PathBuf>,
    #[serde(default)]
    pub has_ui_tooling: bool,
    #[serde(default)]
    pub compile_tasks: Vec<String>,
}

impl PreviewGradleModel {
    /// Returns `true` when Gradle exported no classes, resources, or classpath entries
    /// (for example, when run against a non-Android root project `":"`).
    pub fn is_empty(&self) -> bool {
        self.class_dirs.is_empty()
            && self.r_class_jars.is_empty()
            && self.classpath.is_empty()
            && self.aar_res_dirs.is_empty()
            && self.merged_assets_dirs.is_empty()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CachedPreviewModel {
    version: u32,
    build_files_hash: String,
    model: PreviewGradleModel,
}

/// Parameters for invoking `preview-model.gradle` on one Android module and variant.
pub struct PreviewModelRequest<'a> {
    /// Workspace/project root used as the unified [`with_build_slot`] queue key.
    pub project_root: &'a Path,
    /// Gradle build directory (where `settings.gradle(.kts)` lives).
    pub build_dir: &'a Path,
    /// Build cache root (for init scripts and cached model JSON).
    pub cache_dir: &'a Path,
    /// Gradle executable (`gradlew` or configured Gradle distribution).
    pub gradle_command: &'a str,
    /// Build environment (`JAVA_HOME`, `ANDROID_HOME`, etc.).
    pub env: &'a BTreeMap<String, String>,
    /// Target Gradle project path (e.g. `":app"` or `":"`).
    pub module_path: &'a str,
    /// Selected Android build variant (e.g. `"debug"`, `"freeDebug"`).
    pub variant: &'a str,
    /// When `true`, runs `compile<Variant>Kotlin`, `compile<Variant>JavaWithJavac`,
    /// `process<Variant>Resources` (or `generate<Variant>RFile`), and `merge<Variant>Assets`
    /// before exporting paths.
    pub compile: bool,
    /// Pass `--offline` to Gradle.
    pub offline: bool,
    /// Optional Gradle model used for build-file fingerprinting and Isolated Projects cache lookup.
    pub gradle_model: Option<&'a GradleModel>,
}

/// Parses the `@openidea-preview-model\t{...}` line emitted by `preview-model.gradle`.
pub fn parse_preview_model_output(output: &str) -> Option<PreviewGradleModel> {
    output.lines().rev().find_map(|line| {
        let json = line.strip_prefix(PREVIEW_MODEL_LINE)?;
        serde_json::from_str::<PreviewGradleModel>(json).ok()
    })
}

fn cache_file_path(cache_dir: &Path, build_rel_dir: &str, module_path: &str, variant: &str) -> PathBuf {
    let dir = gradle::cache_dir(cache_dir, build_rel_dir).join("android-preview");
    let mut hasher = blake3::Hasher::new();
    hasher.update(module_path.as_bytes());
    hasher.update(&[0u8]);
    hasher.update(variant.as_bytes());
    let hash = hasher.finalize().to_hex();
    dir.join(format!("preview-model-{}.json", &hash.as_str()[..16]))
}

fn build_files_hash(project_root: &Path, build_dir: &Path, gradle_model: Option<&GradleModel>) -> String {
    if let Some(model) = gradle_model {
        return sync::hash_gradle_files(&gradle::build_files(project_root, model));
    }
    let mut files = Vec::new();
    for name in gradle::SETTINGS_FILES.iter().chain(gradle::BUILD_FILES.iter()) {
        let p = build_dir.join(name);
        if p.is_file() {
            files.push(p);
        }
    }
    let prop = build_dir.join("gradle.properties");
    if prop.is_file() {
        files.push(prop);
    }
    sync::hash_gradle_files(&files)
}

/// Returns the last extracted preview model for `(module_path, variant)` if build scripts
/// have not changed and its exported directories still exist on disk.
pub fn load_cached_preview_model(
    project_root: &Path,
    cache_dir: &Path,
    gradle_model: &GradleModel,
    module_path: &str,
    variant: &str,
) -> Option<PreviewGradleModel> {
    let path = cache_file_path(cache_dir, &gradle_model.dir, module_path, variant);
    let bytes = std::fs::read(&path).ok()?;
    let cached: CachedPreviewModel = serde_json::from_slice(&bytes).ok()?;
    if cached.version != PREVIEW_MODEL_CACHE_VERSION || cached.model.is_empty() {
        return None;
    }
    let expected_hash = build_files_hash(project_root, &project_root.join(&gradle_model.dir), Some(gradle_model));
    if cached.build_files_hash != expected_hash {
        return None;
    }
    if cached.model.aar_res_dirs.iter().any(|d| !d.is_dir()) {
        return None;
    }
    if cached.model.class_dirs.iter().any(|d| !d.is_dir()) {
        return None;
    }
    Some(cached.model)
}

fn save_cached_preview_model(
    project_root: &Path,
    cache_dir: &Path,
    build_dir: &Path,
    gradle_model: Option<&GradleModel>,
    model: &PreviewGradleModel,
) {
    if model.is_empty() {
        return;
    }
    let rel_dir = gradle_model.map(|m| m.dir.as_str()).unwrap_or("");
    let path = cache_file_path(cache_dir, rel_dir, &model.project_path, &model.variant);
    let Some(parent) = path.parent() else { return };
    if std::fs::create_dir_all(parent).is_err() {
        return;
    }
    let payload = CachedPreviewModel {
        version: PREVIEW_MODEL_CACHE_VERSION,
        build_files_hash: build_files_hash(project_root, build_dir, gradle_model),
        model: model.clone(),
    };
    if let Ok(json) = serde_json::to_vec(&payload) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

/// Writes `content` to `path` only when missing or changed so Gradle does not recompile
/// unchanged init scripts on every invocation.
fn write_if_changed(path: &Path, content: &str) -> std::io::Result<()> {
    if std::fs::read_to_string(path).ok().as_deref() == Some(content) {
        return Ok(());
    }
    std::fs::write(path, content)
}

fn capitalize_variant(variant: &str) -> String {
    let mut chars = variant.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

/// Resolves the narrowest single-module Kotlin compile task for incremental Compose preview rebuilds.
fn fast_kotlin_compile_task(module_path: &str, variant: &str, cached: &PreviewGradleModel) -> String {
    let task_name = if cached.compile_tasks.iter().any(|t| t == "compileAndroidMain") {
        "compileAndroidMain".to_owned()
    } else if let Some(kt) = cached.compile_tasks.iter().find(|t| t.starts_with("compile") && t.ends_with("Kotlin")) {
        kt.clone()
    } else {
        let is_kmp_android = cached.class_dirs.iter().chain(cached.r_class_jars.iter()).any(|p| {
            let norm = p.to_string_lossy().replace('\\', "/");
            norm.contains("/androidMain/") || norm.ends_with("/androidMain")
        });
        if is_kmp_android {
            "compileAndroidMain".to_owned()
        } else {
            let v = if variant.trim().is_empty() { "debug" } else { variant.trim() };
            format!("compile{}Kotlin", capitalize_variant(v))
        }
    };
    if module_path == ":" || module_path.is_empty() {
        format!(":{task_name}")
    } else {
        format!("{module_path}:{task_name}")
    }
}

/// Fast incremental compile path when a valid cached [`PreviewGradleModel`] already exists
/// (no Gradle build files changed). Runs only the module's Kotlin compile task without
/// `--init-script`, without disabling Configuration Cache, and without triggering
/// `openideaPreviewModel`'s full `runtimeClasspath` artifact resolution.
///
/// Returns `Ok(true)` if compilation succeeded, `Ok(false)` if the inferred task name does not
/// exist in this project (caller should fall back to [`extract_preview_model`]), or `Err` on
/// actual compilation / Gradle errors or cancellation.
pub fn compile_preview_module(
    req: &PreviewModelRequest<'_>,
    cached: &PreviewGradleModel,
    cancel: &CancellationToken,
    on_progress: &dyn Fn(&str),
) -> IdeResult<bool> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    with_build_slot(
        req.project_root,
        cancel,
        || on_progress("Waiting for the running Gradle build…"),
        || {
            let task_path = fast_kotlin_compile_task(req.module_path, req.variant, cached);
            let mut args: Vec<String> = vec!["--console=plain".into()];
            if req.offline {
                args.push("--offline".into());
            }
            args.push(task_path.clone());

            let out = process::run_bounded(req.gradle_command, &args, req.build_dir, req.env, cancel, |_, line| {
                if let Some(task) = line.trim().strip_prefix("> Task ") {
                    on_progress(&format!("Running {}", task.split_whitespace().next().unwrap_or(task)));
                }
            })?;
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if out.success {
                return Ok(true);
            }
            // If this project uses a non-standard Kotlin compile task name, let the caller
            // fall back to `openideaPreviewModel` instead of failing.
            if out.text.contains("not found in project") || out.text.contains("not found in root project") {
                tracing::debug!(task = %task_path, "fast preview compile task not found; falling back to preview-model");
                return Ok(false);
            }
            let summary = sync::error_summary(&out);
            Err(IdeError::internal(format!("Gradle preview build failed:\n{summary}")))
        },
    )
}

/// Runs `preview-model.gradle` (and optional compile/resource tasks) inside the unified
/// per-project `ide-build` queue, returning the exported [`PreviewGradleModel`].
pub fn extract_preview_model(
    req: &PreviewModelRequest<'_>,
    cancel: &CancellationToken,
    on_progress: &dyn Fn(&str),
) -> IdeResult<PreviewGradleModel> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    with_build_slot(
        req.project_root,
        cancel,
        || on_progress("Waiting for the running Gradle build…"),
        || extract_preview_model_locked(req, cancel, on_progress),
    )
}

fn extract_preview_model_locked(
    req: &PreviewModelRequest<'_>,
    cancel: &CancellationToken,
    on_progress: &dyn Fn(&str),
) -> IdeResult<PreviewGradleModel> {
    let rel_dir = req.gradle_model.map(|m| m.dir.as_str()).unwrap_or("");
    let script_dir = gradle::cache_dir(req.cache_dir, rel_dir);
    std::fs::create_dir_all(&script_dir)?;

    let task_path = if req.module_path == ":" || req.module_path.is_empty() {
        ":openideaPreviewModel".to_owned()
    } else {
        format!("{}:openideaPreviewModel", req.module_path)
    };
    let target_prop = if req.module_path.is_empty() { ":" } else { req.module_path };
    let variant = if req.variant.trim().is_empty() { "debug" } else { req.variant.trim() };

    let attempt = |per_project: bool| -> IdeResult<(Output, Option<PreviewGradleModel>)> {
        let extra = if per_project { gradle::CANONICAL_PATHS_SCRIPT } else { "" };
        let script_name =
            if per_project { "openidea-preview-model-isolated.gradle" } else { "openidea-preview-model.gradle" };
        let init_script = script_dir.join(script_name);
        write_if_changed(&init_script, &format!("{PREVIEW_MODEL_INIT_SCRIPT}\n{extra}"))?;

        let mut args: Vec<String> = vec!["--console=plain".into()];
        if per_project {
            args.push(gradle::ISOLATED_PROJECTS_ARG.into());
        } else {
            args.push("-Dorg.gradle.configuration-cache=false".into());
            args.extend(gradle::no_isolated_projects(req.build_dir, req.env));
        }
        args.extend([
            "--init-script".into(),
            init_script.to_string_lossy().into_owned(),
            format!("-Popenidea.target={target_prop}"),
            format!("-Popenidea.variant={variant}"),
            format!("-Popenidea.compile={}", if req.compile { "true" } else { "false" }),
        ]);
        if req.offline {
            args.push("--offline".into());
        }
        args.push(task_path.clone());

        let mut parsed: Option<PreviewGradleModel> = None;
        let out = process::run_bounded(req.gradle_command, &args, req.build_dir, req.env, cancel, |_, line| {
            if let Some(json) = line.strip_prefix(PREVIEW_MODEL_LINE) {
                if let Ok(model) = serde_json::from_str::<PreviewGradleModel>(json) {
                    parsed = Some(model);
                }
            } else if let Some(task) = line.trim().strip_prefix("> Task ") {
                on_progress(&format!("Running {}", task.split_whitespace().next().unwrap_or(task)));
            }
        })?;
        Ok((out, parsed))
    };

    let isolated = gradle::enables_isolated_projects(req.build_dir, req.env)
        && req.gradle_model.is_none_or(|m| !sync::isolated_projects_failed(req.project_root, req.cache_dir, m));
    let (mut out, mut model) = attempt(isolated)?;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    if isolated && (!out.success || model.is_none()) {
        (out, model) = attempt(false)?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
    }

    if !out.success {
        let summary = sync::error_summary(&out);
        return Err(IdeError::internal(format!("Gradle preview build failed:\n{summary}")));
    }
    let model = model.or_else(|| parse_preview_model_output(&out.text)).ok_or_else(|| {
        IdeError::internal(format!(
            "Gradle did not emit Android preview model for {target_prop} ({variant}). Ensure the module applies an Android Gradle Plugin."
        ))
    })?;

    save_cached_preview_model(req.project_root, req.cache_dir, req.build_dir, req.gradle_model, &model);
    Ok(model)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    #[test]
    fn parses_preview_model_json_line() {
        let output = format!(
            "> Task :app:compileDebugKotlin UP-TO-DATE\n\
             {PREVIEW_MODEL_LINE}{{\"projectPath\":\":app\",\"variant\":\"debug\",\
             \"classDirs\":[\"/p/app/build/classes\"],\"rClassJars\":[\"/p/app/build/R.jar\"],\
             \"classpath\":[\"/p/app/build/classes\",\"/p/app/build/R.jar\",\"/cache/ui-tooling.jar\"],\
             \"aarResDirs\":[\"/cache/material3/res\"],\"mergedAssetsDirs\":[\"/p/app/build/assets\"],\
             \"hasUiTooling\":true,\"compileTasks\":[\"compileDebugKotlin\",\"processDebugResources\"]}}\n"
        );
        let model = parse_preview_model_output(&output).expect("model parsed");
        assert_eq!(model.project_path, ":app");
        assert_eq!(model.variant, "debug");
        assert_eq!(model.class_dirs, vec![PathBuf::from("/p/app/build/classes")]);
        assert_eq!(model.r_class_jars, vec![PathBuf::from("/p/app/build/R.jar")]);
        assert_eq!(model.aar_res_dirs, vec![PathBuf::from("/cache/material3/res")]);
        assert_eq!(model.merged_assets_dirs, vec![PathBuf::from("/p/app/build/assets")]);
        assert!(model.has_ui_tooling);
        assert_eq!(model.compile_tasks, vec!["compileDebugKotlin", "processDebugResources"]);
    }

    #[test]
    fn preview_model_waits_on_unified_build_slot_and_honors_cancel() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let held = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));

        let root_bg = root.clone();
        let held_bg = Arc::clone(&held);
        let release_bg = Arc::clone(&release);
        let holder = std::thread::spawn(move || {
            let cancel = CancellationToken::new();
            with_build_slot(
                &root_bg,
                &cancel,
                || {},
                || {
                    held_bg.store(true, Ordering::Release);
                    while !release_bg.load(Ordering::Acquire) {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Ok(())
                },
            )
            .unwrap();
        });

        while !held.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(5));
        }

        let cancel = CancellationToken::new();
        let cancel_trigger = cancel.clone();
        let waited = Arc::new(AtomicBool::new(false));
        let waited_ref = Arc::clone(&waited);
        let req = PreviewModelRequest {
            project_root: &root,
            build_dir: &root,
            cache_dir: &root.join("cache"),
            gradle_command: "nonexistent-gradle",
            env: &BTreeMap::new(),
            module_path: ":app",
            variant: "debug",
            compile: false,
            offline: false,
            gradle_model: None,
        };
        let err = extract_preview_model(&req, &cancel, &|_| {
            waited_ref.store(true, Ordering::Release);
            cancel_trigger.cancel();
        })
        .unwrap_err();
        assert!(waited.load(Ordering::Acquire), "expected preview extraction to queue on unified build slot");
        assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);

        release.store(true, Ordering::Release);
        holder.join().unwrap();
    }

    #[test]
    fn cached_preview_model_invalidates_when_build_script_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let cache = root.join("cache");
        let classes = root.join("app/build/classes");
        let aar_res = root.join("aar/res");
        std::fs::create_dir_all(&classes).unwrap();
        std::fs::create_dir_all(&aar_res).unwrap();
        std::fs::write(root.join("settings.gradle.kts"), "include(\":app\")\n").unwrap();
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(root.join("app/build.gradle.kts"), "// v1\nplugins { id(\"com.android.application\") }\n")
            .unwrap();

        let gradle_model = gradle::load_build(&root, Path::new("")).unwrap();
        let exported = PreviewGradleModel {
            project_path: ":app".into(),
            variant: "debug".into(),
            class_dirs: vec![classes],
            r_class_jars: Vec::new(),
            classpath: Vec::new(),
            aar_res_dirs: vec![aar_res],
            merged_assets_dirs: Vec::new(),
            has_ui_tooling: true,
            compile_tasks: Vec::new(),
        };
        save_cached_preview_model(&root, &cache, &root, Some(&gradle_model), &exported);

        let hit = load_cached_preview_model(&root, &cache, &gradle_model, ":app", "debug");
        assert_eq!(hit, Some(exported));

        // Modifying build.gradle.kts invalidates the cached preview model.
        std::fs::write(
            root.join("app/build.gradle.kts"),
            "plugins { id(\"com.android.application\") }\ndependencies { implementation(\"a:b:1\") }\n",
        )
        .unwrap();
        let miss = load_cached_preview_model(&root, &cache, &gradle_model, ":app", "debug");
        assert_eq!(miss, None);
    }

    #[test]
    fn empty_preview_model_is_never_cached_or_loaded() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let cache = root.join("cache");
        std::fs::write(root.join("settings.gradle.kts"), "rootProject.name = \"demo\"\n").unwrap();

        let gm = GradleModel { dir: String::new(), ..GradleModel::default() };
        let empty_model = PreviewGradleModel {
            project_path: ":".into(),
            variant: "debug".into(),
            class_dirs: Vec::new(),
            r_class_jars: Vec::new(),
            classpath: Vec::new(),
            aar_res_dirs: Vec::new(),
            merged_assets_dirs: Vec::new(),
            has_ui_tooling: false,
            compile_tasks: Vec::new(),
        };
        assert!(empty_model.is_empty());

        save_cached_preview_model(&root, &cache, &root, Some(&gm), &empty_model);
        let cache_path = cache_file_path(&cache, "", ":", "debug");
        assert!(!cache_path.exists(), "empty preview model must not be written to cache");

        // Even if a pre-existing empty cache file is present from an older version, ignore it.
        std::fs::create_dir_all(cache_path.parent().unwrap()).unwrap();
        let stale = CachedPreviewModel {
            version: PREVIEW_MODEL_CACHE_VERSION,
            build_files_hash: build_files_hash(&root, &root, Some(&gm)),
            model: empty_model,
        };
        std::fs::write(&cache_path, serde_json::to_vec(&stale).unwrap()).unwrap();
        assert!(load_cached_preview_model(&root, &cache, &gm, ":", "debug").is_none());
    }
}
