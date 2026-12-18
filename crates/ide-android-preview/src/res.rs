//! Android layout resource directory merging and `AndroidManifest.xml` default theme extraction.

use ide_build::gradle::ReportedProject;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Android XML namespace for `android:*` attributes.
const ANDROID_NS: &str = "http://schemas.android.com/apk/res/android";

/// Fallback theme when no `AndroidManifest.xml` specifies `android:theme`.
pub const DEFAULT_FALLBACK_THEME: &str = "@android:style/Theme.Material.Light";

/// Fallback `applicationId` when neither Gradle metadata nor manifests provide one.
pub const DEFAULT_APPLICATION_ID: &str = "com.example.preview";

/// Resolved Android module resources, manifests, and default theme for a layout XML file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedLayoutContext {
    /// Gradle module path (e.g. `":app"`), if resolved from a synced `ReportedProject`.
    pub module_path: Option<String>,
    /// Selected build variant (e.g. `"freeDebug"`), if resolved from Gradle metadata.
    pub variant: Option<String>,
    /// Effective application id or package name.
    pub application_id: String,
    /// Existing `res/` directories merged lowest-priority first (`main`, flavors, buildType, variant).
    pub res_dirs: Vec<PathBuf>,
    /// Existing `assets/` directories merged lowest-priority first.
    pub asset_dirs: Vec<PathBuf>,
    /// Existing `AndroidManifest.xml` files ordered highest-priority first.
    pub manifest_paths: Vec<PathBuf>,
    /// Default theme extracted from the highest-priority manifest, or [`DEFAULT_FALLBACK_THEME`].
    pub default_theme: String,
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
        variant: variant.map(|v| v.name),
        application_id,
        res_dirs,
        asset_dirs,
        manifest_paths,
        default_theme,
    })
}

fn resolve_from_filesystem(project_root: &Path, layout_file: &Path) -> ResolvedLayoutContext {
    let mut res_dirs = Vec::new();
    let mut asset_dirs = Vec::new();
    let mut manifests_low_to_high = Vec::new();

    if let Some(owning_res) = find_enclosing_res_dir(layout_file) {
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
        variant: None,
        application_id,
        res_dirs,
        asset_dirs,
        manifest_paths,
        default_theme,
    }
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
    dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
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
        let root = dunce::canonicalize(tmp.path()).unwrap();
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
                    },
                    Flavor {
                        name: "paid".into(),
                        dimension: Some("tier".into()),
                        application_id: None,
                        application_id_suffix: Some(".paid".into()),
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
        let root = dunce::canonicalize(tmp.path()).unwrap();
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
}
