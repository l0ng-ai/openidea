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
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Stdout prefix printed by `preview-model.gradle`.
pub const PREVIEW_MODEL_LINE: &str = "@openidea-preview-model\t";

const PREVIEW_MODEL_INIT_SCRIPT: &str = include_str!("preview-model.gradle");
const PREVIEW_MODEL_CACHE_VERSION: u32 = 4;

/// Public Kotlin compiler inputs exported from the module's `KotlinCompile` task
/// for single-file Fast Preview compilation via `K2JVMCompiler`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KotlinFastCompileSpec {
    #[serde(default)]
    pub compiler_classpath: Vec<PathBuf>,
    #[serde(default)]
    pub plugin_classpath: Vec<PathBuf>,
    #[serde(default)]
    pub compile_libraries: Vec<PathBuf>,
    #[serde(default)]
    pub free_compiler_args: Vec<String>,
    #[serde(default)]
    pub plugin_options: Vec<String>,
    #[serde(default)]
    pub jvm_target: Option<String>,
    #[serde(default)]
    pub module_name: Option<String>,
}

/// Outcome of a single-file Fast Preview Kotlin compilation attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FastCompileOutcome {
    /// Compiled the single `.kt` file into this overlay directory.
    Compiled(PathBuf),
    /// Single-file compilation could not complete cleanly; caller should fall back to Gradle.
    FallbackToGradle(String),
}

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
    #[serde(default)]
    pub kotlin_fast_compile: Option<KotlinFastCompileSpec>,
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

/// Scans cached `PreviewGradleModel` entries for sibling modules in the same Gradle build
/// and returns existing `ui-tooling*.jar` paths from any module that has `has_ui_tooling == true`.
///
/// This lets multi-module / KMP subprojects (which often declare `ui-tooling-preview` without
/// duplicating `androidRuntimeClasspath(ui-tooling)`) reuse a sibling module's standard
/// `ComposeViewAdapter` jar on the preview classpath without any extra Gradle invocation.
pub fn find_cached_ui_tooling_jars(cache_dir: &Path, build_rel_dir: &str) -> Vec<PathBuf> {
    let dir = gradle::cache_dir(cache_dir, build_rel_dir).join("android-preview");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut jars = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let Ok(cached) = serde_json::from_slice::<CachedPreviewModel>(&bytes) else {
            continue;
        };
        if cached.version == 0 || cached.version > PREVIEW_MODEL_CACHE_VERSION || !cached.model.has_ui_tooling {
            continue;
        }
        for cp in &cached.model.classpath {
            if !cp.is_file() || jars.contains(cp) {
                continue;
            }
            let norm = cp.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
            if !norm.ends_with(".jar")
                || norm.contains("sources")
                || norm.contains("javadoc")
                || norm.contains("ui-tooling-preview")
                || norm.contains("ui-tooling-data")
            {
                continue;
            }
            if norm.contains("ui-tooling") {
                jars.push(cp.clone());
                continue;
            }
            if norm.ends_with("/classes.jar") && jar_contains_compose_view_adapter(cp) {
                jars.push(cp.clone());
            }
        }
        if !jars.is_empty() {
            break;
        }
    }
    jars
}

fn jar_contains_compose_view_adapter(jar_path: &Path) -> bool {
    let Ok(file) = std::fs::File::open(jar_path) else {
        return false;
    };
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return false;
    };
    archive.by_name("androidx/compose/ui/tooling/ComposeViewAdapter.class").is_ok()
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

            let out = process::run_bounded_for_project(
                req.project_root,
                req.gradle_command,
                &args,
                req.build_dir,
                req.env,
                cancel,
                |_, line| {
                    if let Some(task) = line.trim().strip_prefix("> Task ") {
                        on_progress(&format!("Running {}", task.split_whitespace().next().unwrap_or(task)));
                    }
                },
            )?;
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if out.success {
                let rel_dir = req.gradle_model.map(|m| m.dir.as_str()).unwrap_or("");
                clear_module_overlays(req.cache_dir, rel_dir, req.module_path, req.variant);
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

fn module_overlays_root(cache_dir: &Path, build_rel_dir: &str, module_path: &str, variant: &str) -> PathBuf {
    let dir = gradle::cache_dir(cache_dir, build_rel_dir).join("android-preview").join("overlays");
    let mut hasher = blake3::Hasher::new();
    hasher.update(module_path.as_bytes());
    hasher.update(&[0u8]);
    hasher.update(variant.as_bytes());
    let hash = hasher.finalize().to_hex();
    dir.join(&hash.as_str()[..16])
}

/// Deterministic overlay `.class` output directory for single-file Fast Preview compilation.
pub fn fast_compile_overlay_dir(
    cache_dir: &Path,
    build_rel_dir: &str,
    module_path: &str,
    variant: &str,
    file_path: &Path,
) -> PathBuf {
    let root = module_overlays_root(cache_dir, build_rel_dir, module_path, variant);
    let norm = file_path.to_string_lossy().replace('\\', "/");
    let hash = blake3::hash(norm.as_bytes()).to_hex();
    root.join(&hash.as_str()[..16])
}

/// Removes any stale Fast Preview overlays for `(module_path, variant)` after a full Gradle build.
pub fn clear_module_overlays(cache_dir: &Path, build_rel_dir: &str, module_path: &str, variant: &str) {
    let root = module_overlays_root(cache_dir, build_rel_dir, module_path, variant);
    let _ = std::fs::remove_dir_all(root);
}

fn dir_contains_class_file(dir: &Path) -> bool {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&cur) else { continue };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.extension().is_some_and(|e| e.eq_ignore_ascii_case("class")) {
                return true;
            }
        }
    }
    false
}

fn resolve_java_executable(env: &BTreeMap<String, String>) -> String {
    if let Some(home) = env.get("JAVA_HOME").filter(|s| !s.trim().is_empty()) {
        let exe = if cfg!(windows) { "java.exe" } else { "java" };
        let candidate = Path::new(home).join("bin").join(exe);
        if candidate.is_file() {
            return candidate.to_string_lossy().into_owned();
        }
    }
    if cfg!(windows) { "java.exe".into() } else { "java".into() }
}

fn quote_argfile_token(token: &str) -> String {
    if token.is_empty() || token.chars().any(|c| c.is_whitespace() || matches!(c, '"' | '\'' | '\\')) {
        let escaped = token.replace('\\', "\\\\").replace('"', "\\\"");
        format!("\"{escaped}\"")
    } else {
        token.to_owned()
    }
}

fn build_fast_compile_argfile(
    spec: &KotlinFastCompileSpec,
    model: &PreviewGradleModel,
    overlay_dir: &Path,
    file_path: &Path,
) -> String {
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut cp_entries: Vec<String> = Vec::new();
    let mut push_cp = |p: &Path| {
        if !p.exists() {
            return;
        }
        let s = p.to_string_lossy().into_owned();
        if !cp_entries.contains(&s) {
            cp_entries.push(s);
        }
    };
    for d in &model.class_dirs {
        push_cp(d);
    }
    for j in &model.r_class_jars {
        push_cp(j);
    }
    for lib in &spec.compile_libraries {
        push_cp(lib);
    }
    for cp in &model.classpath {
        push_cp(cp);
    }

    let mut lines: Vec<String> = vec![
        "-d".into(),
        quote_argfile_token(&overlay_dir.to_string_lossy()),
        "-no-stdlib".into(),
        "-no-reflect".into(),
    ];
    if let Some(jvm_target) = spec.jvm_target.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        lines.push("-jvm-target".into());
        lines.push(quote_argfile_token(jvm_target));
    }
    if let Some(module_name) = spec.module_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        lines.push("-module-name".into());
        lines.push(quote_argfile_token(module_name));
    }
    if !cp_entries.is_empty() {
        lines.push("-classpath".into());
        lines.push(quote_argfile_token(&cp_entries.join(sep)));
    }
    let friend_dirs: Vec<String> =
        model.class_dirs.iter().filter(|d| d.is_dir()).map(|d| d.to_string_lossy().into_owned()).collect();
    if !friend_dirs.is_empty() {
        lines.push(quote_argfile_token(&format!("-Xfriend-paths={}", friend_dirs.join(","))));
    }
    for plugin in &spec.plugin_classpath {
        if plugin.exists() {
            lines.push(quote_argfile_token(&format!("-Xplugin={}", plugin.to_string_lossy())));
        }
    }
    for opt in &spec.plugin_options {
        let trimmed = opt.trim();
        if !trimmed.is_empty() {
            lines.push("-P".into());
            lines.push(quote_argfile_token(trimmed));
        }
    }
    let mut has_lambdas_flag = false;
    let mut has_string_concat_flag = false;
    let mut skip_next = false;
    for arg in &spec.free_compiler_args {
        if skip_next {
            skip_next = false;
            continue;
        }
        let trimmed = arg.trim();
        if trimmed.is_empty() {
            continue;
        }
        if matches!(trimmed, "-d" | "-classpath" | "-cp") {
            skip_next = true;
            continue;
        }
        if trimmed.starts_with("-Xfriend-paths=") {
            continue;
        }
        if trimmed.starts_with("-Xlambdas=") {
            has_lambdas_flag = true;
        }
        if trimmed.starts_with("-Xstring-concat=") {
            has_string_concat_flag = true;
        }
        lines.push(quote_argfile_token(trimmed));
    }
    // Avoid invokedynamic LambdaMetafactory / StringConcatFactory BootstrapMethodError when a
    // single-file overlay is layered over Gradle-compiled module classes.
    if !has_lambdas_flag {
        lines.push("-Xlambdas=class".into());
    }
    if !has_string_concat_flag {
        lines.push("-Xstring-concat=inline".into());
    }
    lines.push(quote_argfile_token(&file_path.to_string_lossy()));
    lines.join("\n")
}

/// Compiles a single `.kt` file into an isolated overlay directory using the public
/// `org.jetbrains.kotlin.cli.jvm.K2JVMCompiler` CLI and the module's cached classpath.
///
/// Uses zero non-public APIs and avoids invoking Gradle for single-file UI edits.
/// Returns [`FastCompileOutcome::FallbackToGradle`] if the single-file compile cannot succeed
/// (e.g. cross-file signature changes or missing compiler jars) so the caller can seamlessly
/// fall back to Gradle incremental compilation.
const FAST_DAEMON_IDLE_TIMEOUT: Duration = Duration::from_secs(90);

struct ResidentFastCompiler {
    key: String,
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    last_used: Instant,
}

impl ResidentFastCompiler {
    fn shutdown(mut self) {
        let _ = writeln!(self.stdin, "__EXIT__");
        let _ = self.stdin.flush();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonCompileResponse {
    exit_code: i32,
    #[serde(default)]
    output: String,
}

static FAST_COMPILER_DAEMON: OnceLock<Mutex<Option<ResidentFastCompiler>>> = OnceLock::new();
static FAST_DAEMON_REAPER_STARTED: OnceLock<()> = OnceLock::new();

fn ensure_fast_daemon_reaper() {
    FAST_DAEMON_REAPER_STARTED.get_or_init(|| {
        let _ = std::thread::Builder::new().name("kotlin-fast-compile-reaper".into()).spawn(|| {
            loop {
                std::thread::sleep(Duration::from_secs(15));
                let Some(lock) = FAST_COMPILER_DAEMON.get() else { continue };
                let Ok(mut guard) = lock.lock() else { continue };
                if guard.as_ref().is_some_and(|d| d.last_used.elapsed() >= FAST_DAEMON_IDLE_TIMEOUT)
                    && let Some(daemon) = guard.take()
                {
                    daemon.shutdown();
                }
            }
        });
    });
}

fn run_via_resident_daemon(
    java_bin: &str,
    helper_jar: &Path,
    compiler_cp: &[String],
    build_dir: &Path,
    env: &BTreeMap<String, String>,
    argfile_path: &Path,
) -> Option<(bool, String)> {
    ensure_fast_daemon_reaper();
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut full_cp = Vec::with_capacity(compiler_cp.len() + 1);
    full_cp.push(helper_jar.to_string_lossy().into_owned());
    full_cp.extend(compiler_cp.iter().cloned());
    let cp_joined = full_cp.join(sep);
    let daemon_key = format!("{java_bin}\0{cp_joined}");

    let lock = FAST_COMPILER_DAEMON.get_or_init(|| Mutex::new(None));
    let Ok(mut guard) = lock.lock() else {
        return None;
    };

    let needs_spawn = match guard.as_mut() {
        Some(d) => d.key != daemon_key || d.child.try_wait().ok().flatten().is_some(),
        None => true,
    };
    if needs_spawn {
        if let Some(old) = guard.take() {
            old.shutdown();
        }
        let mut cmd = Command::new(java_bin);
        cmd.args(["-cp", &cp_joined, "ai.openidea.android.preview.KotlinFastCompileDaemon"])
            .current_dir(build_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for (k, v) in env {
            cmd.env(k, v);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().ok()?;
        let stdin = child.stdin.take()?;
        let stdout = BufReader::new(child.stdout.take()?);
        *guard = Some(ResidentFastCompiler { key: daemon_key, child, stdin, stdout, last_used: Instant::now() });
    }

    let daemon = guard.as_mut()?;
    let write_ok = writeln!(daemon.stdin, "{}", argfile_path.to_string_lossy()).is_ok() && daemon.stdin.flush().is_ok();
    if !write_ok {
        if let Some(dead) = guard.take() {
            dead.shutdown();
        }
        return None;
    }
    let mut line = String::new();
    match daemon.stdout.read_line(&mut line) {
        Ok(n) if n > 0 => {
            daemon.last_used = Instant::now();
            if let Ok(resp) = serde_json::from_str::<DaemonCompileResponse>(line.trim()) {
                return Some((resp.exit_code == 0, resp.output));
            }
        }
        _ => {}
    }
    if let Some(dead) = guard.take() {
        dead.shutdown();
    }
    None
}

pub fn fast_compile_kotlin_file(
    req: &PreviewModelRequest<'_>,
    model: &PreviewGradleModel,
    file_path: &Path,
    helper_jar: Option<&Path>,
    cancel: &CancellationToken,
    on_progress: &dyn Fn(&str),
) -> IdeResult<FastCompileOutcome> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let Some(spec) = model.kotlin_fast_compile.as_ref() else {
        return Ok(FastCompileOutcome::FallbackToGradle("no fast-compile spec".into()));
    };
    let compiler_cp: Vec<String> =
        spec.compiler_classpath.iter().filter(|p| p.exists()).map(|p| p.to_string_lossy().into_owned()).collect();
    if compiler_cp.is_empty() {
        return Ok(FastCompileOutcome::FallbackToGradle("empty kotlin compiler classpath".into()));
    }

    let rel_dir = req.gradle_model.map(|m| m.dir.as_str()).unwrap_or("");
    let overlay_dir = fast_compile_overlay_dir(req.cache_dir, rel_dir, req.module_path, req.variant, file_path);
    let _ = std::fs::remove_dir_all(&overlay_dir);
    if let Err(err) = std::fs::create_dir_all(&overlay_dir) {
        return Ok(FastCompileOutcome::FallbackToGradle(format!("mkdir overlay failed: {err}")));
    }
    let argfile_path = overlay_dir.with_extension("args");
    let argfile_body = build_fast_compile_argfile(spec, model, &overlay_dir, file_path);
    if let Err(err) = std::fs::write(&argfile_path, argfile_body) {
        return Ok(FastCompileOutcome::FallbackToGradle(format!("write argfile failed: {err}")));
    }

    let java_bin = resolve_java_executable(req.env);
    let file_label = file_path.file_name().and_then(|n| n.to_str()).unwrap_or("file.kt");
    on_progress(&format!("Fast compiling {file_label}…"));

    // Prefer the resident K2JVMCompiler daemon (zero JVM cold start, ~300-500ms); fall back to one-shot JVM.
    if let Some(jar) = helper_jar.filter(|p| p.is_file())
        && let Some((success, output)) =
            run_via_resident_daemon(&java_bin, jar, &compiler_cp, req.build_dir, req.env, &argfile_path)
    {
        let _ = std::fs::remove_file(&argfile_path);
        if cancel.is_cancelled() {
            let _ = std::fs::remove_dir_all(&overlay_dir);
            return Err(IdeError::cancelled());
        }
        if success && dir_contains_class_file(&overlay_dir) {
            return Ok(FastCompileOutcome::Compiled(overlay_dir));
        }
        let _ = std::fs::remove_dir_all(&overlay_dir);
        return Ok(FastCompileOutcome::FallbackToGradle(output));
    }

    let sep = if cfg!(windows) { ";" } else { ":" };
    let args = vec![
        "-cp".to_owned(),
        compiler_cp.join(sep),
        "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler".to_owned(),
        format!("@{}", argfile_path.to_string_lossy()),
    ];
    let out = process::run_bounded(&java_bin, &args, req.build_dir, req.env, cancel, |_, _| {})?;
    let _ = std::fs::remove_file(&argfile_path);
    if cancel.is_cancelled() {
        let _ = std::fs::remove_dir_all(&overlay_dir);
        return Err(IdeError::cancelled());
    }
    if out.success && dir_contains_class_file(&overlay_dir) {
        return Ok(FastCompileOutcome::Compiled(overlay_dir));
    }
    let _ = std::fs::remove_dir_all(&overlay_dir);
    Ok(FastCompileOutcome::FallbackToGradle(sync::error_summary(&out)))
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
            args.extend(gradle::NO_CONFIGURATION_CACHE.map(String::from));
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
        let out = process::run_bounded_for_project(
            req.project_root,
            req.gradle_command,
            &args,
            req.build_dir,
            req.env,
            cancel,
            |_, line| {
                if let Some(json) = line.strip_prefix(PREVIEW_MODEL_LINE) {
                    if let Ok(model) = serde_json::from_str::<PreviewGradleModel>(json) {
                        parsed = Some(model);
                    }
                } else if let Some(task) = line.trim().strip_prefix("> Task ") {
                    on_progress(&format!("Running {}", task.split_whitespace().next().unwrap_or(task)));
                }
            },
        )?;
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
    if req.compile {
        let rel_dir = req.gradle_model.map(|m| m.dir.as_str()).unwrap_or("");
        clear_module_overlays(req.cache_dir, rel_dir, req.module_path, req.variant);
    }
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
            kotlin_fast_compile: None,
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
            kotlin_fast_compile: None,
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
