//! Android layout resource directory merging and `AndroidManifest.xml` default theme extraction.

use ide_build::android_preview::PreviewGradleModel;
use ide_build::gradle::ReportedProject;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Android XML namespace for `android:*` attributes.
const ANDROID_NS: &str = "http://schemas.android.com/apk/res/android";

/// Fallback theme when no `AndroidManifest.xml` specifies `android:theme`.
pub const DEFAULT_FALLBACK_THEME: &str = "@android:style/Theme.Material.Light";

/// Fallback `applicationId` when neither Gradle metadata nor manifests provide one.
pub const DEFAULT_APPLICATION_ID: &str = "com.example.preview";

/// Resolved Android module resources, manifests, Gradle preview artifacts, and default theme
/// for a layout XML or Compose Kotlin source file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedLayoutContext {
    /// Gradle module path (e.g. `":app"`), if resolved from a synced `ReportedProject`.
    pub module_path: Option<String>,
    /// Absolute module root directory (e.g. `.../app`), if detected.
    pub module_dir: Option<PathBuf>,
    /// Selected build variant (e.g. `"freeDebug"`), if resolved from Gradle metadata.
    pub variant: Option<String>,
    /// Effective application id or package name.
    pub application_id: String,
    /// Existing `res/` directories merged lowest-priority first (`main`, flavors, buildType, variant).
    pub res_dirs: Vec<PathBuf>,
    /// External AAR `res/` directories (with sibling `AndroidManifest.xml` / `R.txt`) from Gradle.
    pub aar_res_dirs: Vec<PathBuf>,
    /// Existing `assets/` and `merged_assets/` directories merged lowest-priority first.
    pub asset_dirs: Vec<PathBuf>,
    /// Compiled Kotlin/Java output directories of the module from Gradle.
    pub class_dirs: Vec<PathBuf>,
    /// Full module + dependency classpath (excluding stub `android.jar`) from Gradle.
    pub classpath: Vec<PathBuf>,
    /// Whether `androidx.compose.ui:ui-tooling` is resolved on the module's variant classpath.
    pub has_ui_tooling: Option<bool>,
    /// Existing `AndroidManifest.xml` files ordered highest-priority first.
    pub manifest_paths: Vec<PathBuf>,
    /// Default theme extracted from the highest-priority manifest, or [`DEFAULT_FALLBACK_THEME`].
    pub default_theme: String,
}

impl ResolvedLayoutContext {
    /// Merges external AAR `res/`, `merged_assets`, compiled `classDirs`, `classpath`, and
    /// `hasUiTooling` exported by `preview-model.gradle`.
    pub fn apply_gradle_preview_model(&mut self, gradle: &PreviewGradleModel) {
        self.aar_res_dirs = existing_dirs(gradle.aar_res_dirs.clone());
        let mut combined_assets = self.asset_dirs.clone();
        for dir in &gradle.merged_assets_dirs {
            push_unique_dir(&mut combined_assets, dir.clone());
        }
        self.asset_dirs = existing_dirs(combined_assets);
        self.class_dirs = existing_dirs(gradle.class_dirs.clone());

        let mut cp = Vec::new();
        for entry in &gradle.classpath {
            if !entry.exists() || is_stub_android_jar(entry) {
                continue;
            }
            let norm = normalize_path(entry);
            if !cp.contains(&norm) {
                cp.push(norm);
            }
        }
        self.classpath = cp;
        self.has_ui_tooling = Some(gradle.has_ui_tooling);
        if self.module_path.is_none() && !gradle.project_path.is_empty() {
            self.module_path = Some(gradle.project_path.clone());
        }
        if self.variant.is_none() && !gradle.variant.is_empty() {
            self.variant = Some(gradle.variant.clone());
        }
    }
}

fn is_stub_android_jar(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return false };
    let lower_name = name.to_ascii_lowercase();
    if !lower_name.ends_with(".jar") {
        return false;
    }
    let norm = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    (lower_name == "android.jar" && norm.contains("/platforms/android-"))
        || lower_name == "core-for-system-modules.jar"
        || lower_name == "android-stubs-src.jar"
}

/// Resolves the resource directories, assets, manifests, and default theme for `layout_file`.
///
/// Prefers the selected variant's source sets from synced Gradle `ReportedProject` metadata
/// (`ide-build::android::ReportedAndroid`), and falls back to conventional `src/<set>/res`
/// directory layout when Gradle sync data is not yet available.
pub fn resolve_layout_context(
    project_root: &Path,
    reported: &[ReportedProject],
    build_variants: &BTreeMap<String, String>,
    layout_file: &Path,
) -> ResolvedLayoutContext {
    let norm_layout = normalize_path(layout_file);
    let norm_root = normalize_path(project_root);

    if let Some(ctx) = resolve_from_reported(reported, build_variants, &norm_layout) {
        return ctx;
    }
    resolve_from_filesystem(&norm_root, &norm_layout)
}

fn resolve_from_reported(
    reported: &[ReportedProject],
    build_variants: &BTreeMap<String, String>,
    layout_file: &Path,
) -> Option<ResolvedLayoutContext> {
    let mut best: Option<(&ReportedProject, usize)> = None;
    for proj in reported {
        let Some(android) = proj.android.as_ref() else { continue };
        let module_dir = normalize_path(Path::new(&proj.dir));
        let in_res = android
            .source_sets
            .iter()
            .flat_map(|s| s.res.iter())
            .any(|dir| layout_file.starts_with(normalize_path(Path::new(dir))));
        let in_module = layout_file.starts_with(&module_dir);
        if !in_res && !in_module {
            continue;
        }
        let depth = module_dir.components().count();
        if best.is_none_or(|(_, best_depth)| depth >= best_depth) {
            best = Some((proj, depth));
        }
    }

    let (proj, _) = best?;
    let android = proj.android.as_ref()?;
    let chosen = build_variants.get(&proj.path).map(String::as_str);
    let variant = android.select(chosen);

    let mut res_dirs: Vec<PathBuf> = match &variant {
        Some(v) => android.variant_res_dirs(v),
        None => android
            .source_sets
            .iter()
            .filter(|s| s.name == "main")
            .flat_map(|s| s.res.iter().map(PathBuf::from))
            .collect(),
    };
    let mut asset_dirs: Vec<PathBuf> = match &variant {
        Some(v) => android.variant_asset_dirs(v),
        None => android
            .source_sets
            .iter()
            .filter(|s| s.name == "main")
            .flat_map(|s| s.assets.iter().map(PathBuf::from))
            .collect(),
    };
    let mut manifests_low_to_high: Vec<PathBuf> = match &variant {
        Some(v) => android.variant_manifests(v),
        None => android
            .source_sets
            .iter()
            .filter(|s| s.name == "main")
            .filter_map(|s| s.manifest.as_ref().map(PathBuf::from))
            .collect(),
    };

    // If the user opened a layout inside another source set's res/ (e.g. `src/release/res/layout/`
    // while the selected variant is `freeDebug`), include that res/ and manifest at highest priority
    // so sibling values resolve cleanly.
    if let Some(owning_res) = find_enclosing_res_dir(layout_file) {
        push_unique_dir(&mut res_dirs, owning_res.to_path_buf());
        if let Some(set_dir) = owning_res.parent() {
            let sibling_manifest = set_dir.join("AndroidManifest.xml");
            if sibling_manifest.is_file() {
                push_unique_file(&mut manifests_low_to_high, sibling_manifest);
            }
            let sibling_assets = set_dir.join("assets");
            if sibling_assets.is_dir() {
                push_unique_dir(&mut asset_dirs, sibling_assets);
            }
        }
    }

    let res_dirs = existing_dirs(res_dirs);
    let asset_dirs = existing_dirs(asset_dirs);
    let manifest_paths = existing_files_high_to_low(manifests_low_to_high);

    let default_theme =
        manifest_paths.iter().find_map(|p| read_manifest_theme(p)).unwrap_or_else(|| DEFAULT_FALLBACK_THEME.to_owned());

    let application_id = variant
        .as_ref()
        .and_then(|v| android.application_id(v))
        .or_else(|| android.namespace.clone())
        .or_else(|| manifest_paths.iter().find_map(|p| read_manifest_package(p)))
        .unwrap_or_else(|| DEFAULT_APPLICATION_ID.to_owned());

    Some(ResolvedLayoutContext {
        module_path: Some(proj.path.clone()),
        module_dir: Some(normalize_path(Path::new(&proj.dir))),
        variant: variant.map(|v| v.name),
        application_id,
        res_dirs,
        aar_res_dirs: Vec::new(),
        asset_dirs,
        class_dirs: Vec::new(),
        classpath: Vec::new(),
        has_ui_tooling: None,
        manifest_paths,
        default_theme,
    })
}

fn resolve_from_filesystem(project_root: &Path, target_file: &Path) -> ResolvedLayoutContext {
    let mut res_dirs = Vec::new();
    let mut asset_dirs = Vec::new();
    let mut manifests_low_to_high = Vec::new();
    let module_dir = find_enclosing_module_dir(project_root, target_file);

    if let Some(owning_res) = find_enclosing_res_dir(target_file) {
        if let Some(set_dir) = owning_res.parent()
            && let Some(src_dir) = set_dir.parent()
            && src_dir.file_name().and_then(|n| n.to_str()) == Some("src")
        {
            let main_dir = src_dir.join("main");
            if main_dir != set_dir {
                push_unique_dir(&mut res_dirs, main_dir.join("res"));
                push_unique_dir(&mut asset_dirs, main_dir.join("assets"));
                push_unique_file(&mut manifests_low_to_high, main_dir.join("AndroidManifest.xml"));
            }
            push_unique_dir(&mut res_dirs, owning_res.to_path_buf());
            push_unique_dir(&mut asset_dirs, set_dir.join("assets"));
            push_unique_file(&mut manifests_low_to_high, set_dir.join("AndroidManifest.xml"));
        } else {
            push_unique_dir(&mut res_dirs, owning_res.to_path_buf());
            if let Some(parent) = owning_res.parent() {
                push_unique_dir(&mut asset_dirs, parent.join("assets"));
                push_unique_file(&mut manifests_low_to_high, parent.join("AndroidManifest.xml"));
            }
        }
    } else if let Some(src_dir) = find_enclosing_src_dir(target_file) {
        // Kotlin/Java source under `<module>/src/<set>/(kotlin|java)/...`.
        let main_dir = src_dir.join("main");
        push_unique_dir(&mut res_dirs, main_dir.join("res"));
        push_unique_dir(&mut asset_dirs, main_dir.join("assets"));
        push_unique_file(&mut manifests_low_to_high, main_dir.join("AndroidManifest.xml"));

        if let Some(rel) = target_file.strip_prefix(src_dir).ok()
            && let Some(set_name) = rel.components().next()
        {
            let set_dir = src_dir.join(set_name);
            if set_dir != main_dir {
                push_unique_dir(&mut res_dirs, set_dir.join("res"));
                push_unique_dir(&mut asset_dirs, set_dir.join("assets"));
                push_unique_file(&mut manifests_low_to_high, set_dir.join("AndroidManifest.xml"));
            }
        }
    } else if let Some(mod_dir) = &module_dir
        && mod_dir.join("src/main/res").is_dir()
    {
        res_dirs.push(mod_dir.join("src/main/res"));
        asset_dirs.push(mod_dir.join("src/main/assets"));
        manifests_low_to_high.push(mod_dir.join("src/main/AndroidManifest.xml"));
    } else if project_root.join("src/main/res").is_dir() {
        res_dirs.push(project_root.join("src/main/res"));
        asset_dirs.push(project_root.join("src/main/assets"));
        manifests_low_to_high.push(project_root.join("src/main/AndroidManifest.xml"));
    }

    let res_dirs = existing_dirs(res_dirs);
    let asset_dirs = existing_dirs(asset_dirs);
    let manifest_paths = existing_files_high_to_low(manifests_low_to_high);

    let default_theme =
        manifest_paths.iter().find_map(|p| read_manifest_theme(p)).unwrap_or_else(|| DEFAULT_FALLBACK_THEME.to_owned());

    let application_id = manifest_paths
        .iter()
        .find_map(|p| read_manifest_package(p))
        .unwrap_or_else(|| DEFAULT_APPLICATION_ID.to_owned());

    ResolvedLayoutContext {
        module_path: None,
        module_dir,
        variant: None,
        application_id,
        res_dirs,
        aar_res_dirs: Vec::new(),
        asset_dirs,
        class_dirs: Vec::new(),
        classpath: Vec::new(),
        has_ui_tooling: None,
        manifest_paths,
        default_theme,
    }
}

fn find_enclosing_src_dir(file: &Path) -> Option<&Path> {
    file.ancestors().skip(1).find(|p| p.file_name().and_then(|n| n.to_str()) == Some("src"))
}

fn has_gradle_build_script(dir: &Path) -> bool {
    dir.join("build.gradle.kts").is_file() || dir.join("build.gradle").is_file()
}

fn has_gradle_settings_script(dir: &Path) -> bool {
    dir.join("settings.gradle.kts").is_file() || dir.join("settings.gradle").is_file()
}

fn find_enclosing_module_dir(project_root: &Path, file: &Path) -> Option<PathBuf> {
    let within_project = file.starts_with(project_root);
    for dir in file.ancestors().skip(1) {
        if within_project && !dir.starts_with(project_root) {
            break;
        }
        if has_gradle_build_script(dir) {
            return Some(normalize_path(dir));
        }
        if has_gradle_settings_script(dir) || dir.join(".git").exists() {
            break;
        }
    }
    None
}

/// Walks upward from `start_dir` to find the nearest Gradle build root (`settings.gradle(.kts)`),
/// stopping at a repository boundary (`.git`) so lookups never escape into unrelated parent folders.
pub fn find_enclosing_gradle_root(start_dir: &Path) -> Option<PathBuf> {
    let start = if start_dir.is_file() { start_dir.parent()? } else { start_dir };
    for dir in start.ancestors() {
        if has_gradle_settings_script(dir) {
            return Some(normalize_path(dir));
        }
        if dir.join(".git").exists() {
            break;
        }
    }
    None
}

/// Derives a conventional Gradle project path (e.g. `":feature"` or `":libs:ui"`, or `":"` for root)
/// from `module_dir` relative to `gradle_root`.
pub fn derive_gradle_module_path(gradle_root: &Path, module_dir: &Path) -> Option<String> {
    let norm_root = normalize_path(gradle_root);
    let norm_module = normalize_path(module_dir);
    let rel = norm_module.strip_prefix(&norm_root).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(seg) => {
                let s = seg.to_str()?;
                if !s.is_empty() {
                    parts.push(s);
                }
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir | std::path::Component::RootDir | std::path::Component::Prefix(_) => {
                return None;
            }
        }
    }
    if parts.is_empty() { Some(":".to_owned()) } else { Some(format!(":{}", parts.join(":"))) }
}

/// Finds the enclosing `res` folder of a layout file (e.g. `.../res/layout/activity_main.xml` -> `.../res`).
fn find_enclosing_res_dir(layout_file: &Path) -> Option<&Path> {
    let layout_dir = layout_file.parent()?;
    let res_dir = layout_dir.parent()?;
    if res_dir.file_name().and_then(|n| n.to_str()) == Some("res") {
        return Some(res_dir);
    }
    layout_file.ancestors().skip(1).find(|p| p.file_name().and_then(|n| n.to_str()) == Some("res"))
}

fn normalize_path(path: &Path) -> PathBuf {
    ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn push_unique_dir(list: &mut Vec<PathBuf>, dir: PathBuf) {
    let norm = normalize_path(&dir);
    if !list.iter().any(|existing| normalize_path(existing) == norm) {
        list.push(dir);
    }
}

fn push_unique_file(list: &mut Vec<PathBuf>, file: PathBuf) {
    let norm = normalize_path(&file);
    if !list.iter().any(|existing| normalize_path(existing) == norm) {
        list.push(file);
    }
}

fn existing_dirs(dirs: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for dir in dirs {
        if !dir.is_dir() {
            continue;
        }
        let norm = normalize_path(&dir);
        if !out.contains(&norm) {
            out.push(norm);
        }
    }
    out
}

fn existing_files_high_to_low(files_low_to_high: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for file in files_low_to_high.into_iter().rev() {
        if !file.is_file() {
            continue;
        }
        let norm = normalize_path(&file);
        if !out.contains(&norm) {
            out.push(norm);
        }
    }
    out
}

fn read_manifest_theme(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    parse_manifest_theme(&text)
}

fn read_manifest_package(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    parse_manifest_package(&text)
}

/// Extracts the default `android:theme` from an `AndroidManifest.xml` document.
///
/// Checks `<application android:theme="...">` first, then the launcher `<activity>` /
/// `<activity-alias>`, then the first `<activity>` declaring `android:theme`.
/// Ignores blank values and unresolved `${placeholder}` expressions.
pub fn parse_manifest_theme(xml: &str) -> Option<String> {
    let doc = roxmltree::Document::parse(xml).ok()?;

    if let Some(theme) = doc.descendants().find(|n| n.has_tag_name("application")).and_then(android_theme) {
        return Some(theme);
    }

    let activities: Vec<_> =
        doc.descendants().filter(|n| n.has_tag_name("activity") || n.has_tag_name("activity-alias")).collect();

    // Prefer the launcher activity's theme if `<application>` did not declare one.
    for activity in &activities {
        let is_launcher = activity.children().any(|c| c.has_tag_name("intent-filter") && has_main_launcher(c));
        if is_launcher && let Some(theme) = android_theme(*activity) {
            return Some(theme);
        }
    }

    activities.into_iter().find_map(android_theme)
}

/// Extracts `<manifest package="...">` when present and non-empty.
pub fn parse_manifest_package(xml: &str) -> Option<String> {
    let doc = roxmltree::Document::parse(xml).ok()?;
    let root = doc.root_element();
    if !root.has_tag_name("manifest") {
        return None;
    }
    let pkg = root.attribute("package")?.trim();
    (!pkg.is_empty() && !pkg.contains("${")).then(|| pkg.to_owned())
}

fn android_theme(node: roxmltree::Node<'_, '_>) -> Option<String> {
    let raw = node.attribute((ANDROID_NS, "theme"))?.trim();
    if raw.is_empty() || raw.contains("${") {
        return None;
    }
    Some(raw.to_owned())
}

fn has_main_launcher(filter: roxmltree::Node<'_, '_>) -> bool {
    let has = |tag: &str, name: &str| {
        filter.children().any(|c| c.has_tag_name(tag) && c.attribute((ANDROID_NS, "name")).map(str::trim) == Some(name))
    };
    has("action", "android.intent.action.MAIN") && has("category", "android.intent.category.LAUNCHER")
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_build::android::{AndroidSourceSet, BuildType, Flavor, ReportedAndroid};

    #[test]
    fn parses_application_and_activity_themes_from_manifest() {
        let app_manifest = r#"<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example.notes">
  <application android:theme="@android:style/Theme.Material.Light">
    <activity android:name=".MainActivity" android:theme="@android:style/Theme.Material" />
  </application>
</manifest>"#;
        assert_eq!(parse_manifest_theme(app_manifest).as_deref(), Some("@android:style/Theme.Material.Light"));
        assert_eq!(parse_manifest_package(app_manifest).as_deref(), Some("com.example.notes"));

        // Custom namespace prefix and launcher-activity fallback when `<application>` omits theme.
        let activity_fallback = r#"<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:a="http://schemas.android.com/apk/res/android">
  <application a:label="Demo">
    <activity a:name=".Other" a:theme="@style/Theme.Other" />
    <activity a:name=".Launcher" a:theme="@android:style/Theme.DeviceDefault">
      <intent-filter>
        <action a:name="android.intent.action.MAIN" />
        <category a:name="android.intent.category.LAUNCHER" />
      </intent-filter>
    </activity>
  </application>
</manifest>"#;
        assert_eq!(parse_manifest_theme(activity_fallback).as_deref(), Some("@android:style/Theme.DeviceDefault"));

        // Unresolved manifest placeholder or malformed XML returns None.
        let placeholder = r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:theme="${appTheme}" />
</manifest>"#;
        assert_eq!(parse_manifest_theme(placeholder), None);
        assert_eq!(parse_manifest_theme("<broken"), None);
    }

    #[test]
    fn merges_selected_variant_source_sets_in_priority_order() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let app = root.join("app");

        let main_res = app.join("src/main/res");
        let free_res = app.join("src/free/res");
        let debug_res = app.join("src/debug/res");
        let paid_res = app.join("src/paid/res");
        let release_res = app.join("src/release/res");
        for d in [&main_res, &free_res, &debug_res, &paid_res, &release_res] {
            std::fs::create_dir_all(d.join("layout")).unwrap();
        }
        let layout = main_res.join("layout/activity_main.xml");
        std::fs::write(&layout, "<TextView/>").unwrap();

        let main_manifest = app.join("src/main/AndroidManifest.xml");
        std::fs::write(
            &main_manifest,
            r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:theme="@android:style/Theme.Material.Light" />
</manifest>"#,
        )
        .unwrap();
        let release_manifest = app.join("src/release/AndroidManifest.xml");
        std::fs::write(
            &release_manifest,
            r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:theme="@android:style/Theme.Material" />
</manifest>"#,
        )
        .unwrap();

        let mk_set = |name: &str, res: &Path, manifest: Option<&Path>| AndroidSourceSet {
            name: name.into(),
            manifest: manifest.map(|p| p.to_string_lossy().into_owned()),
            src: Vec::new(),
            aidl: Vec::new(),
            res: vec![res.to_string_lossy().into_owned()],
            resources: Vec::new(),
            assets: Vec::new(),
        };

        let reported = vec![ReportedProject {
            path: ":app".into(),
            dir: app.to_string_lossy().into_owned(),
            build_dir: None,
            source_sets: Vec::new(),
            resolvable_configurations: None,
            java: None,
            build: None,
            android: Some(ReportedAndroid {
                kind: "application".into(),
                namespace: Some("com.example.notes".into()),
                application_id: Some("com.example.notes".into()),
                application_id_suffix: None,
                compile_sdk: Some("android-36".into()),
                min_sdk: Some(24),
                target_sdk: Some(36),
                flavor_dimensions: vec!["tier".into()],
                product_flavors: vec![
                    Flavor {
                        name: "free".into(),
                        dimension: Some("tier".into()),
                        application_id: None,
                        application_id_suffix: Some(".free".into()),
                        is_default: false,
                    },
                    Flavor {
                        name: "paid".into(),
                        dimension: Some("tier".into()),
                        application_id: None,
                        application_id_suffix: Some(".paid".into()),
                        is_default: false,
                    },
                ],
                build_types: vec![
                    BuildType { name: "debug".into(), application_id_suffix: Some(".debug".into()) },
                    BuildType { name: "release".into(), application_id_suffix: None },
                ],
                test_build_type: Some("debug".into()),
                source_sets: vec![
                    mk_set("main", &main_res, Some(&main_manifest)),
                    mk_set("free", &free_res, None),
                    mk_set("paid", &paid_res, None),
                    mk_set("debug", &debug_res, None),
                    mk_set("release", &release_res, Some(&release_manifest)),
                ],
                unit_test_tasks: None,
            }),
        }];

        // Default selection (first debug variant = freeDebug).
        let ctx_debug = resolve_layout_context(&root, &reported, &BTreeMap::new(), &layout);
        assert_eq!(ctx_debug.module_path.as_deref(), Some(":app"));
        assert_eq!(ctx_debug.variant.as_deref(), Some("freeDebug"));
        assert_eq!(ctx_debug.application_id, "com.example.notes.free.debug");
        assert_eq!(ctx_debug.res_dirs, vec![main_res.clone(), free_res.clone(), debug_res.clone()]);
        assert_eq!(ctx_debug.default_theme, "@android:style/Theme.Material.Light");

        // Explicit paidRelease variant overrides manifest theme and merges paid + release res dirs.
        let variants = BTreeMap::from([(":app".to_owned(), "paidRelease".to_owned())]);
        let ctx_release = resolve_layout_context(&root, &reported, &variants, &layout);
        assert_eq!(ctx_release.variant.as_deref(), Some("paidRelease"));
        assert_eq!(ctx_release.application_id, "com.example.notes.paid");
        assert_eq!(ctx_release.res_dirs, vec![main_res, paid_res, release_res]);
        assert_eq!(ctx_release.default_theme, "@android:style/Theme.Material");
    }

    #[test]
    fn falls_back_to_filesystem_before_gradle_sync() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let main_res = root.join("app/src/main/res");
        let release_res = root.join("app/src/release/res");
        std::fs::create_dir_all(main_res.join("layout")).unwrap();
        std::fs::create_dir_all(release_res.join("layout")).unwrap();
        std::fs::write(
            root.join("app/src/main/AndroidManifest.xml"),
            r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example.demo">
  <application android:theme="@android:style/Theme.Material.Light.NoActionBar" />
</manifest>"#,
        )
        .unwrap();
        let layout = release_res.join("layout/screen.xml");
        std::fs::write(&layout, "<FrameLayout/>").unwrap();

        let ctx = resolve_layout_context(&root, &[], &BTreeMap::new(), &layout);
        assert_eq!(ctx.module_path, None);
        assert_eq!(ctx.res_dirs, vec![main_res, release_res]);
        assert_eq!(ctx.default_theme, "@android:style/Theme.Material.Light.NoActionBar");
        assert_eq!(ctx.application_id, "com.example.demo");
    }

    #[test]
    fn resolves_kotlin_source_and_merges_gradle_preview_model() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let app = root.join("app");
        let main_res = app.join("src/main/res");
        let main_assets = app.join("src/main/assets");
        let kt_file = app.join("src/main/kotlin/com/example/MainActivity.kt");
        let aar_res = root.join("cache/material3/res");
        let merged_assets = app.join("build/intermediates/assets/debug/mergeDebugAssets");
        let classes = app.join("build/classes");
        let stub_android = root.join("sdk/platforms/android-36/android.jar");
        let ui_tooling = root.join("cache/ui-tooling.jar");

        for d in [&main_res, &main_assets, &aar_res, &merged_assets, &classes] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::create_dir_all(kt_file.parent().unwrap()).unwrap();
        std::fs::create_dir_all(stub_android.parent().unwrap()).unwrap();
        std::fs::write(app.join("build.gradle.kts"), "").unwrap();
        std::fs::write(&kt_file, "package com.example\n").unwrap();
        std::fs::write(&stub_android, b"stub").unwrap();
        std::fs::write(&ui_tooling, b"tooling").unwrap();

        let mut ctx = resolve_layout_context(&root, &[], &BTreeMap::new(), &kt_file);
        assert_eq!(ctx.module_dir, Some(app.clone()));
        assert_eq!(ctx.res_dirs, vec![main_res]);
        assert_eq!(ctx.asset_dirs, vec![main_assets.clone()]);

        ctx.apply_gradle_preview_model(&PreviewGradleModel {
            project_path: ":app".into(),
            variant: "debug".into(),
            class_dirs: vec![classes.clone()],
            r_class_jars: Vec::new(),
            classpath: vec![classes.clone(), stub_android, ui_tooling.clone()],
            aar_res_dirs: vec![aar_res.clone()],
            merged_assets_dirs: vec![merged_assets.clone()],
            has_ui_tooling: true,
            compile_tasks: vec!["compileDebugKotlin".into()],
            kotlin_fast_compile: None,
        });

        assert_eq!(ctx.module_path.as_deref(), Some(":app"));
        assert_eq!(ctx.variant.as_deref(), Some("debug"));
        assert_eq!(ctx.aar_res_dirs, vec![aar_res]);
        assert_eq!(ctx.asset_dirs, vec![main_assets, merged_assets]);
        assert_eq!(ctx.class_dirs, vec![classes.clone()]);
        assert_eq!(ctx.classpath, vec![classes, ui_tooling]);
        assert_eq!(ctx.has_ui_tooling, Some(true));
    }

    #[test]
    fn resolves_layout_in_external_multi_root_gradle_repo_and_derives_module_path() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let primary_root = base.join("host-app");
        let sibling_root = base.join("feature-repo");
        let nested_mod = sibling_root.join("libs/ui-components");
        let layout = nested_mod.join("src/main/res/layout/screen_feed.xml");

        std::fs::create_dir_all(&primary_root).unwrap();
        std::fs::create_dir_all(layout.parent().unwrap()).unwrap();
        std::fs::write(sibling_root.join("settings.gradle.kts"), "include(\":libs:ui-components\")\n").unwrap();
        std::fs::write(nested_mod.join("build.gradle.kts"), "").unwrap();
        std::fs::write(&layout, "<FrameLayout/>").unwrap();

        let ctx = resolve_layout_context(&primary_root, &[], &BTreeMap::new(), &layout);
        assert_eq!(ctx.module_dir, Some(nested_mod.clone()));
        assert_eq!(find_enclosing_gradle_root(&nested_mod), Some(sibling_root.clone()));
        assert_eq!(derive_gradle_module_path(&sibling_root, &nested_mod).as_deref(), Some(":libs:ui-components"));
        assert_eq!(derive_gradle_module_path(&sibling_root, &sibling_root).as_deref(), Some(":"));
        assert_eq!(derive_gradle_module_path(&sibling_root, &sibling_root.join("../escape")), None);
    }
}
