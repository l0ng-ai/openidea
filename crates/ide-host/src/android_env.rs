//! The project's Android SDK (`languages.android.sdk`, else detected): every child started in an
//! Android project gets it through [`ide_core::project_env`] as `ANDROID_HOME` and
//! `ANDROID_SDK_ROOT`, with `platform-tools` first on `PATH` — Gradle, kotlin-lsp, jdtls, runs and
//! terminals. After a Gradle sync, a missing SDK, `platform-tools` or compile platform is reported
//! with the `sdkmanager` command that installs it.

use crate::project::Project;
use ide_android::SdkSource;
use ide_core::IdeEvent;
use ide_core::event::NotifyLevel;
use ide_core::project_env::AndroidSdk;
use ide_core::settings::Settings;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Whether `root` is an Android project: the SDK setting, a `local.properties` (Android Studio
/// writes one into every project), an Android module in the last Gradle sync, or a root build
/// script naming an Android plugin. The scripts count before any sync: AGP needs the SDK to
/// configure the build at all.
fn is_android(root: &Path, cache: &Path, settings: &Settings) -> bool {
    !settings.languages.android.sdk.trim().is_empty()
        || std::fs::read_to_string(root.join("local.properties")).is_ok_and(|t| ide_android::sdk_dir(&t).is_some())
        || !ide_build::android_modules(root, cache, settings).is_empty()
        || ide_build::gradle::BUILD_FILES
            .iter()
            .chain(ide_build::gradle::SETTINGS_FILES)
            .any(|name| std::fs::read_to_string(root.join(name)).is_ok_and(|text| names_android_plugin(&text)))
}

/// An Android Gradle plugin id, the plugin's artifact, or a version catalog alias of the plugin.
const ANDROID_PLUGIN_NAMES: &[&str] = &[
    "com.android.application",
    "com.android.library",
    "com.android.test",
    "com.android.dynamic-feature",
    "com.android.kotlin.multiplatform.library",
    "com.android.tools.build:gradle",
    "plugins.android.application",
    "plugins.android.library",
    "plugins.android.test",
    "plugins.android.dynamic.feature",
    "plugins.android.kotlin.multiplatform.library",
    "plugins.androidApplication",
    "plugins.androidLibrary",
    "plugins.androidTest",
    "plugins.androidDynamicFeature",
    "plugins.androidKotlinMultiplatformLibrary",
];

/// `id("com.android.application")`, `alias(libs.plugins.android.library)`,
/// `alias(libs.plugins.androidApplication)`, `com.android.tools.build:gradle`: whole names only,
/// so `com.android.volley` or `com.android.library.x` do not count.
fn names_android_plugin(script: &str) -> bool {
    let part_of_name = |c: char| c.is_alphanumeric() || matches!(c, '.' | '_' | '-');
    ANDROID_PLUGIN_NAMES.iter().any(|name| {
        script.match_indices(name).any(|(i, _)| {
            let before = script[..i].chars().next_back();
            let after = script[i + name.len()..].chars().next();
            // A catalog alias follows `libs.` (any catalog name); an id or artifact stands alone.
            let starts = if name.starts_with("plugins.") {
                before.is_none_or(|c| c == '.' || !part_of_name(c))
            } else {
                !before.is_some_and(part_of_name)
            };
            starts && !after.is_some_and(part_of_name)
        })
    })
}

/// The SDK children of a trusted Android project get. Only a trusted project's: the setting and
/// `local.properties` live in the repository, and `platform-tools` goes first on `PATH`.
fn sdk_for(trusted: bool, root: &Path, cache: &Path, settings: &Settings) -> Option<(PathBuf, SdkSource)> {
    if !trusted || !is_android(root, cache, settings) {
        return None;
    }
    ide_android::resolve_sdk(&settings.languages.android.sdk, root, |k| ide_core::process::host_var_os(k))
}

/// Applies the project's Android SDK to its environment, or clears it; returns whether it changed.
pub fn apply(project: &Project) -> bool {
    let trusted = project.is_trusted() && !project.light;
    let settings = project.settings.effective();
    let sdk = sdk_for(trusted, &project.root, &project.build_cache_dir(), &settings)
        .map(|(dir, source)| AndroidSdk { dir: dir.into_os_string(), explicit: source == SdkSource::Setting });
    let root = ide_core::project_env::set_android_sdk(&project.root, sdk.clone());
    let worktrees = ide_core::project_env::set_android_sdk(project.agents.worktrees_dir(), sdk);
    root || worktrees
}

/// Language servers that read the Android SDK and the Gradle model.
const SERVERS: [&str; 5] = ["kotlin-lsp", "kotlin-language-server", "kmp-lsp", "jdtls", "java-analyzer"];

/// Restarts the running Kotlin / Java language servers: the SDK or the build variant changed.
pub async fn restart_servers(project: &Project) {
    for server in project.lsp.servers().into_iter().filter(|s| SERVERS.contains(&s.name.as_str())) {
        if let Err(e) = project.lsp.restart(server.id).await {
            tracing::warn!("restarting {} for the Android SDK / build variant: {e}", server.name);
        }
    }
}

/// Whether a change of setting `key` may change the Android SDK.
pub fn is_sdk_key(key: &str) -> bool {
    ["languages", "languages.android", "languages.android.sdk"].contains(&key)
}

/// Whether setting `key` changed the selected build variants from `before` to `after`.
pub fn variants_changed(
    key: &str,
    before: Option<&BTreeMap<String, String>>,
    after: &BTreeMap<String, String>,
) -> bool {
    affects_setting(key, "languages.android.buildVariants") && before != Some(after)
}

/// Whether changing setting `key` may change `setting`: the same key, one of its parents or one
/// of its children, at a `.` boundary.
pub fn affects_setting(key: &str, setting: &str) -> bool {
    let below = |a: &str, b: &str| a.strip_prefix(b).is_some_and(|r| r.starts_with('.'));
    key == setting || below(setting, key) || below(key, setting)
}

/// [`apply`], then restarts the language servers when the SDK changed.
pub async fn apply_and_restart(project: &Project) {
    if apply(project) {
        restart_servers(project).await;
    }
}

/// Settings › Languages & Frameworks › Android: the SDK the project resolves to and what it lacks.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidSdkStatus {
    /// The SDK folder, `None` when none was found.
    pub path: Option<String>,
    /// `setting`, `localProperties`, `environment` or `default`.
    pub source: Option<String>,
    /// `sdkmanager` packages the SDK lacks for the synced modules (`platform-tools`, `platforms;android-36`).
    pub missing: Vec<String>,
    /// The command installing `missing`.
    pub install_command: Option<String>,
}

/// The project's SDK whether or not the project is trusted or Android yet (the settings page shows it).
pub fn status(project: &Project) -> AndroidSdkStatus {
    let settings = project.settings.effective();
    let resolved =
        ide_android::resolve_sdk(&settings.languages.android.sdk, &project.root, |k| ide_core::process::host_var_os(k));
    let Some((sdk, source)) = resolved else {
        return AndroidSdkStatus { path: None, source: None, missing: Vec::new(), install_command: None };
    };
    let platforms: Vec<String> = ide_build::android_modules(&project.root, &project.build_cache_dir(), &settings)
        .iter()
        .filter_map(|m| m.compile_sdk.as_deref())
        .map(ide_build::android::platform_dir)
        .collect();
    let missing = ide_android::missing_packages(&sdk, &platforms);
    let install_command = (!missing.is_empty()).then(|| ide_android::sdkmanager_command(&sdk, &missing));
    let source = match source {
        SdkSource::Setting => "setting",
        SdkSource::LocalProperties => "localProperties",
        SdkSource::Environment => "environment",
        SdkSource::Default => "default",
    };
    AndroidSdkStatus {
        path: Some(sdk.to_string_lossy().into_owned()),
        source: Some(source.to_owned()),
        missing,
        install_command,
    }
}

/// The last report per project, so a sync repeating it stays quiet.
static REPORTED: Mutex<Option<HashMap<PathBuf, String>>> = Mutex::new(None);

/// What a project's Android SDK lacks, as `(title, body)`; `None` when nothing does.
fn problem(sdk: Option<&Path>, platforms: &[String]) -> Option<(&'static str, String)> {
    let Some(sdk) = sdk else {
        return Some((
            "Android SDK not found",
            "The Android SDK was not found. Set its location in Settings › Languages & Frameworks › Android, or install it with Android Studio or the Android command-line tools (sdkmanager).".to_owned(),
        ));
    };
    let missing = ide_android::missing_packages(sdk, platforms);
    if missing.is_empty() {
        return None;
    }
    let command = ide_android::sdkmanager_command(sdk, &missing);
    let (path, packages) = (sdk.display(), missing.join(", "));
    Some((
        "Android SDK components missing",
        format!("The Android SDK at {path} lacks {packages}. Install with: {command}"),
    ))
}

/// After a Gradle sync: applies the SDK (an Android module may have appeared) and reports what it lacks.
pub async fn after_gradle_sync(project: &Project) {
    apply_and_restart(project).await;
    let settings = project.settings.effective();
    let modules = ide_build::android_modules(&project.root, &project.build_cache_dir(), &settings);
    let trusted = project.is_trusted() && !project.light;
    let report = if modules.is_empty() || !trusted {
        None
    } else {
        // `missing_packages` drops repeats.
        let platforms: Vec<String> =
            modules.iter().filter_map(|m| m.compile_sdk.as_deref()).map(ide_build::android::platform_dir).collect();
        let sdk = sdk_for(trusted, &project.root, &project.build_cache_dir(), &settings).map(|(dir, _)| dir);
        problem(sdk.as_deref(), &platforms)
    };
    let mut reported = REPORTED.lock().unwrap_or_else(|e| e.into_inner());
    let reported = reported.get_or_insert_with(HashMap::new);
    match report {
        Some((title, body)) if reported.get(&project.root) != Some(&body) => {
            reported.insert(project.root.clone(), body.clone());
            project.sink.emit(IdeEvent::Notify { level: NotifyLevel::Warning, title: title.into(), body: Some(body) });
        }
        Some(_) => {}
        None => {
            reported.remove(&project.root);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_trusted_android_project_gets_an_sdk() {
        let dir = tempfile::tempdir().unwrap();
        let (root, cache, sdk) = (dir.path().join("p"), dir.path().join("cache"), dir.path().join("sdk"));
        std::fs::create_dir_all(&root).unwrap();
        let mut settings = Settings::default();
        assert_eq!(sdk_for(true, &root, &cache, &settings), None, "a plain project gets nothing");
        // Escaped as Android Studio writes it (`C\:\\Users\\…` on Windows).
        let escaped = sdk.display().to_string().replace('\\', "\\\\").replace(':', "\\:");
        std::fs::write(root.join("local.properties"), format!("sdk.dir={escaped}\n")).unwrap();
        assert_eq!(sdk_for(true, &root, &cache, &settings), Some((sdk.clone(), SdkSource::LocalProperties)));
        assert_eq!(sdk_for(false, &root, &cache, &settings), None, "untrusted: its `PATH` must not change");
        let chosen = dir.path().join("chosen-sdk");
        settings.languages.android.sdk = chosen.to_string_lossy().into_owned();
        assert_eq!(sdk_for(true, &root, &cache, &settings), Some((chosen, SdkSource::Setting)));
    }

    #[test]
    fn a_variant_switch_restarts_the_language_servers_only_when_it_changes_them() {
        let free = BTreeMap::from([(":app".to_owned(), "freeDebug".to_owned())]);
        let paid = BTreeMap::from([(":app".to_owned(), "paidRelease".to_owned())]);
        for key in [
            "languages",
            "languages.android",
            "languages.android.buildVariants",
            "languages.android.buildVariants.:app",
        ] {
            assert!(variants_changed(key, Some(&free), &paid), "{key}");
            assert!(!variants_changed(key, Some(&free), &free), "{key}: unchanged");
        }
        assert!(variants_changed("languages.android.buildVariants", None, &paid), "no project before");
        assert!(!variants_changed("languages.android.sdk", Some(&free), &paid), "another key");
        assert!(!variants_changed("languages.java", Some(&free), &paid));
        assert!(!variants_changed("languages.android.buildVariant", Some(&free), &paid), "a truncated key");
        assert!(!variants_changed("languages.androi", Some(&free), &paid), "a truncated parent");
        assert!(
            is_sdk_key("languages.android.sdk")
                && is_sdk_key("languages")
                && !is_sdk_key("languages.android.buildVariants")
        );
    }

    #[test]
    fn android_build_scripts_are_recognised_before_a_sync() {
        assert!(names_android_plugin(r#"plugins { id("com.android.application") version "9.5.3" apply false }"#));
        assert!(names_android_plugin("plugins { alias(libs.plugins.android.library) apply false }"));
        assert!(names_android_plugin("plugins { alias(libs.plugins.androidApplication) apply false }"));
        assert!(names_android_plugin(r#"plugins { id 'com.android.dynamic-feature' }"#));
        assert!(names_android_plugin("classpath 'com.android.tools.build:gradle:8.13.2'"));
        assert!(!names_android_plugin(r#"plugins { kotlin("jvm") version "2.3.0"; application }"#));
        assert!(!names_android_plugin(r#"implementation("com.android.volley:volley:1.2.1")"#), "a library, not AGP");
        assert!(!names_android_plugin("plugins { alias(libs.plugins.androidLibraryLint) }"));
        assert!(!names_android_plugin("val androidLibrary = true // com.android.libraryx"));
        assert!(!names_android_plugin("alias(myplugins.android.application)"), "plugins. needs a left boundary");
        let dir = tempfile::tempdir().unwrap();
        let settings = Settings::default();
        std::fs::write(dir.path().join("build.gradle.kts"), r#"plugins { kotlin("jvm") }"#).unwrap();
        assert!(!is_android(dir.path(), dir.path(), &settings), "a plain JVM Gradle project");
        std::fs::write(dir.path().join("local.properties"), "apiKey=secret\n").unwrap();
        assert!(!is_android(dir.path(), dir.path(), &settings), "local.properties without sdk.dir");
        std::fs::write(dir.path().join("local.properties"), "sdk.dir=/opt/android\n").unwrap();
        assert!(is_android(dir.path(), dir.path(), &settings), "Android Studio's local.properties");
        std::fs::remove_file(dir.path().join("local.properties")).unwrap();
        std::fs::write(dir.path().join("build.gradle.kts"), r#"plugins { id("com.android.library") }"#).unwrap();
        assert!(is_android(dir.path(), dir.path(), &settings));
    }

    #[test]
    fn problems_name_the_sdkmanager_packages() {
        let (title, body) = problem(None, &[]).unwrap();
        assert_eq!(title, "Android SDK not found");
        assert!(body.contains("Settings › Languages & Frameworks › Android"));
        let dir = tempfile::tempdir().unwrap();
        let (title, body) = problem(Some(dir.path()), &["android-36".into()]).unwrap();
        assert_eq!(title, "Android SDK components missing");
        assert!(body.contains("lacks platform-tools, platforms;android-36"), "{body}");
        assert!(body.contains("\"platforms;android-36\""), "{body}");
        std::fs::create_dir_all(dir.path().join("platform-tools")).unwrap();
        let adb = if cfg!(windows) { "adb.exe" } else { "adb" };
        std::fs::write(dir.path().join("platform-tools").join(adb), "").unwrap();
        std::fs::create_dir_all(dir.path().join("platforms/android-36")).unwrap();
        std::fs::write(dir.path().join("platforms/android-36/android.jar"), "").unwrap();
        assert_eq!(problem(Some(dir.path()), &["android-36".into()]), None);
    }
}
