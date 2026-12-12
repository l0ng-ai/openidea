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

/// `sdk.dir` of the `local.properties` beside the project's Gradle build: the root's, or the one in
/// `android/` of a Flutter or React Native project.
fn properties_sdk(root: &Path, settings: &Settings) -> Option<PathBuf> {
    ide_build::gradle::linked_dirs_cached(root, &settings.languages.java.gradle).iter().find_map(|dir| {
        let build = root.join(dir);
        let text = std::fs::read_to_string(build.join("local.properties")).ok()?;
        Some(build.join(ide_android::sdk_dir(&text)?))
    })
}

/// Whether `root` is an Android project: the SDK setting, or, of its linked Gradle builds, a
/// `local.properties` (Android Studio writes one into every project), an Android module in the
/// last sync, or a root or module build script naming an Android plugin. The scripts count before
/// any sync: AGP needs the SDK to configure the build at all. A project without a Gradle build is
/// none, and no file is read to tell: every project is checked while it opens.
fn is_android(root: &Path, cache: &Path, settings: &Settings) -> bool {
    if !settings.languages.android.sdk.trim().is_empty() {
        return true;
    }
    let builds = ide_build::gradle::linked_dirs_cached(root, &settings.languages.java.gradle);
    !builds.is_empty()
        && (properties_sdk(root, settings).is_some()
            || !ide_build::android_modules(root, cache, settings).is_empty()
            || builds.iter().any(|dir| scripts_name_android_plugin(&root.join(dir))))
}

/// A build's root build and settings scripts, then the build scripts of its direct subfolders
/// (`app/build.gradle.kts`) and of the modules its settings script includes at any depth
/// (`include(":feature:app")`). Version catalog aliases of an Android plugin count whatever
/// their name (`alias(libs.plugins.mobileApp)`).
fn scripts_name_android_plugin(root: &Path) -> bool {
    let names = plugin_names(root);
    let names_plugin = |dir: &Path, files: &[&str]| {
        files
            .iter()
            .any(|f| std::fs::read_to_string(dir.join(f)).is_ok_and(|text| names_any(&without_comments(&text), &names)))
    };
    if names_plugin(root, ide_build::gradle::BUILD_FILES) {
        return true;
    }
    let settings: String = ide_build::gradle::SETTINGS_FILES
        .iter()
        .filter_map(|f| std::fs::read_to_string(root.join(f)).ok())
        .map(|text| without_comments(&text))
        .collect::<Vec<_>>()
        .join("\n");
    if names_any(&settings, &names) {
        return true;
    }
    let skipped = |name: &str| name.starts_with('.') || ["build", "node_modules"].contains(&name);
    let children = std::fs::read_dir(root).into_iter().flatten().flatten().filter_map(|e| {
        let name = e.file_name().to_string_lossy().into_owned();
        (!skipped(&name) && e.file_type().is_ok_and(|t| t.is_dir())).then(|| PathBuf::from(name))
    });
    let included =
        included_dirs(&settings).filter(|d| !d.components().any(|c| skipped(&c.as_os_str().to_string_lossy())));
    children.chain(included).any(|dir| names_plugin(&root.join(dir), ide_build::gradle::BUILD_FILES))
}

/// Folders of the Gradle paths a settings script names (`":feature:app"` → `feature/app`).
fn included_dirs(settings: &str) -> impl Iterator<Item = PathBuf> + '_ {
    string_literals(settings).into_iter().filter_map(|literal| {
        let parts: Vec<&str> = literal.strip_prefix(':').unwrap_or(literal).split(':').collect();
        let valid = |p: &&str| !p.is_empty() && p.chars().all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'));
        (literal.contains(':') && parts.iter().all(valid) && !parts.iter().any(|p| *p == ".." || *p == "."))
            .then(|| parts.iter().collect())
    })
}

/// The `"…"` / `'…'` literals of a Gradle script [without its comments](without_comments), each
/// closed by its own quote.
fn string_literals(script: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = script;
    while let Some(i) = rest.find(['"', '\'']) {
        let Some(len) = literal_len(&rest[i..]) else { break };
        out.push(&rest[i + 1..i + len - 1]);
        rest = &rest[i + len..];
    }
    out
}

/// The length of the literal `text` starts with, quotes included: it closes at the first
/// unescaped one (`"\""` is one literal).
fn literal_len(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = 1;
    while i < bytes.len() && bytes[i] != bytes[0] {
        i += if bytes[i] == b'\\' { 2 } else { 1 };
    }
    (i < bytes.len()).then_some(i + 1)
}

/// A Gradle script without its `//` and `/* */` comments; those inside a literal (`"https://…"`) stay.
fn without_comments(script: &str) -> String {
    let mut out = String::with_capacity(script.len());
    let mut rest = script;
    while let Some(i) = rest.find(['"', '\'', '/']) {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        if rest.starts_with("//") {
            rest = rest.find('\n').map_or("", |end| &rest[end..]);
        } else if let Some(comment) = rest.strip_prefix("/*") {
            out.push(' ');
            rest = comment.find("*/").map_or("", |end| &comment[end + 2..]);
        } else {
            let len = if rest.starts_with('/') { 1 } else { literal_len(rest).unwrap_or(rest.len()) };
            out.push_str(&rest[..len]);
            rest = &rest[len..];
        }
    }
    out + rest
}

/// [`ANDROID_PLUGIN_NAMES`] and the accessors (`plugins.mobile.app`) of the project's version
/// catalog aliases of an Android plugin.
fn plugin_names(root: &Path) -> Vec<String> {
    let mut names: Vec<String> = ANDROID_PLUGIN_NAMES.iter().map(|n| (*n).to_owned()).collect();
    let catalog = std::fs::read_to_string(root.join("gradle/libs.versions.toml")).ok();
    let plugins = catalog.as_deref().and_then(|t| t.parse::<toml::Table>().ok()).and_then(|mut t| t.remove("plugins"));
    for (alias, plugin) in plugins.as_ref().and_then(toml::Value::as_table).into_iter().flatten() {
        let id = plugin.as_str().map(|s| s.split(':').next().unwrap_or(s)).or_else(|| plugin.get("id")?.as_str());
        if id.is_some_and(|id| ANDROID_PLUGIN_NAMES[..5].contains(&id)) {
            names.push(format!("plugins.{}", alias.replace(['-', '_'], ".")));
        }
    }
    names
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
#[cfg(test)]
fn names_android_plugin(script: &str) -> bool {
    names_any(script, &ANDROID_PLUGIN_NAMES.iter().map(|n| (*n).to_owned()).collect::<Vec<_>>())
}

/// Whether `script` holds one of `names` as a whole name.
fn names_any(script: &str, names: &[String]) -> bool {
    let part_of_name = |c: char| c.is_alphanumeric() || matches!(c, '.' | '_' | '-');
    names.iter().any(|name| {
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

/// `Some` for a trusted Android project, with the SDK its children get when one is found. Only a
/// trusted project's: the setting and `local.properties` live in the repository, and
/// `platform-tools` goes first on `PATH`.
fn detect(trusted: bool, root: &Path, cache: &Path, settings: &Settings) -> Option<Option<(PathBuf, SdkSource)>> {
    (trusted && is_android(root, cache, settings)).then(|| resolve(root, settings))
}

fn resolve(root: &Path, settings: &Settings) -> Option<(PathBuf, SdkSource)> {
    if settings.languages.android.sdk.trim().is_empty()
        && let Some(dir) = properties_sdk(root, settings)
    {
        return Some((dir, SdkSource::LocalProperties));
    }
    ide_android::resolve_sdk(&settings.languages.android.sdk, root, |k| ide_core::process::host_var_os(k))
}

/// The SDK the project's children actually get: as [`resolve`], except that the `.envrc`'s
/// `ANDROID_HOME` / `ANDROID_SDK_ROOT` wins over everything but the setting, as in
/// [`ide_core::project_env`].
fn effective_sdk(resolved: Option<(PathBuf, SdkSource)>, root: &Path) -> Option<(PathBuf, SdkSource)> {
    if resolved.as_ref().is_some_and(|(_, s)| *s == SdkSource::Setting) {
        return resolved;
    }
    ide_core::project_env::direnv_android_sdk(root)
        .map(|(var, dir)| (root.join(dir), SdkSource::Environment(var)))
        .or(resolved)
}

/// The SDK Gradle builds with: AGP takes `sdk.dir` of `local.properties` over the environment its
/// children get, so over the setting and the `.envrc` too.
fn gradle_sdk(root: &Path, settings: &Settings, effective: Option<PathBuf>) -> Option<PathBuf> {
    properties_sdk(root, settings).or(effective)
}

/// Whether two paths name one folder, however they are written (a link, `..`, the case on Windows).
fn same_dir(a: &Path, b: &Path) -> bool {
    a == b || matches!((dunce::canonicalize(a), dunce::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

/// Held while a project's SDK is stored, so that closing the project either waits and clears it
/// ([`project_closed`]) or keeps it from being stored.
static COMMIT: Mutex<()> = Mutex::new(());

/// Once `project.closed` is cancelled and before its environment is cleared: lets a running
/// [`apply`] finish, and forgets the last report, so the next time the project opens starts anew.
pub fn project_closed(project: &Project) {
    drop(COMMIT.lock().unwrap_or_else(|e| e.into_inner()));
    if let Some(reported) = REPORTED.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        reported.remove(&project.root);
    }
}

/// Applies the project's Android SDK to its environment, or clears it; returns whether it changed.
pub fn apply(project: &Project) -> bool {
    // A window of loose files has no environment, and its folder may be a project's.
    if project.light {
        return false;
    }
    // One at a time, each reading the trust and the settings afresh: of overlapping changes the
    // last one counts, whichever finds its SDK first.
    static APPLY: Mutex<()> = Mutex::new(());
    let _apply = APPLY.lock().unwrap_or_else(|e| e.into_inner());
    let settings = project.settings.effective();
    let to_sdk = |(dir, source): (PathBuf, SdkSource)| AndroidSdk {
        dir: dir.into_os_string(),
        explicit: source == SdkSource::Setting,
    };
    let detected = detect(project.is_trusted(), &project.root, &project.build_cache_dir(), &settings);
    let android = detected.is_some();
    let resolved = detected.flatten();
    let _commit = COMMIT.lock().unwrap_or_else(|e| e.into_inner());
    if project.closed.is_cancelled() {
        return false;
    }
    // The root keeps the detected SDK: its own `.envrc` overrides it live, and once the `.envrc`
    // drops its SDK the detected one applies again. Agent worktrees have no `.envrc` of their own:
    // they follow the root's, kept current through reloads, even when only the `.envrc` names an SDK.
    let worktrees = ide_core::project_env::set_android_sdk_following(
        project.agents.worktrees_dir(),
        resolved.clone().map(to_sdk),
        android.then_some(project.root.as_path()),
    );
    let root = ide_core::project_env::set_android_sdk(&project.root, resolved.map(to_sdk));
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

/// Whether a change of setting `key` may change the Android SDK: its own, or the linked Gradle
/// builds that make the project an Android one.
pub fn is_sdk_key(key: &str) -> bool {
    ["languages", "languages.android", "languages.android.sdk"].contains(&key)
        || affects_setting(key, "languages.java.gradle.linkedProjects")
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
    /// The variable of an `environment` source: `ANDROID_HOME` or `ANDROID_SDK_ROOT`.
    pub variable: Option<String>,
    /// Whether the project's children get it: a trusted Android project's do.
    pub applied: bool,
    /// The SDK Gradle uses instead of `path`, when `sdk.dir` of `local.properties` names another one.
    pub gradle_path: Option<String>,
    /// `sdkmanager` packages Gradle's SDK lacks for the synced modules (`platform-tools`, `platforms;android-36`).
    pub missing: Vec<String>,
    /// The command installing `missing`.
    pub install_command: Option<String>,
}

/// The project's SDK whether or not the project is trusted or Android yet (the settings page shows it).
pub fn status(project: &Project) -> AndroidSdkStatus {
    let settings = project.settings.effective();
    let Some((sdk, source)) = effective_sdk(resolve(&project.root, &settings), &project.root) else {
        return AndroidSdkStatus {
            path: None,
            source: None,
            variable: None,
            applied: false,
            gradle_path: None,
            missing: Vec::new(),
            install_command: None,
        };
    };
    let cache = project.build_cache_dir();
    let platforms: Vec<String> = ide_build::android_modules(&project.root, &cache, &settings)
        .iter()
        .filter_map(|m| m.compile_sdk.as_deref())
        .map(ide_build::android::platform_dir)
        .collect();
    let gradle = properties_sdk(&project.root, &settings).filter(|dir| !same_dir(dir, &sdk));
    let used = gradle.as_ref().unwrap_or(&sdk);
    let missing = ide_android::missing_packages(used, &platforms);
    let install_command = (!missing.is_empty()).then(|| ide_android::sdkmanager_command(used, &missing));
    let (source, variable) = match source {
        SdkSource::Setting => ("setting", None),
        SdkSource::LocalProperties => ("localProperties", None),
        SdkSource::Environment(var) => ("environment", Some(var.to_owned())),
        SdkSource::Default => ("default", None),
    };
    AndroidSdkStatus {
        path: Some(sdk.to_string_lossy().into_owned()),
        source: Some(source.to_owned()),
        variable,
        applied: detect(project.is_trusted() && !project.light, &project.root, &cache, &settings).is_some(),
        gradle_path: gradle.map(|dir| dir.to_string_lossy().into_owned()),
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

/// [`problem`] of an Android project after a sync, which reported its modules or not: without an SDK
/// (none found, or a configured folder that isn't there) the first sync fails before it can, while
/// what an SDK lacks depends on the modules.
fn report_after_sync(sdk: Option<&Path>, modules: bool, platforms: &[String]) -> Option<(&'static str, String)> {
    if sdk.is_some_and(Path::is_dir) && !modules { None } else { problem(sdk, platforms) }
}

/// After a Gradle sync: applies the SDK (an Android module may have appeared) and reports what it
/// lacks. `changed`: the sync applied another SDK before it ran, so the language servers restart.
pub async fn after_gradle_sync(project: &Project, changed: bool) {
    if apply(project) || changed {
        restart_servers(project).await;
    }
    let settings = project.settings.effective();
    let cache = project.build_cache_dir();
    let modules = ide_build::android_modules(&project.root, &cache, &settings);
    let platforms: Vec<String> =
        modules.iter().filter_map(|m| m.compile_sdk.as_deref()).map(ide_build::android::platform_dir).collect();
    let report =
        detect(project.is_trusted() && !project.light, &project.root, &cache, &settings).and_then(|resolved| {
            // The `.envrc` may set an SDK the host resolves none for.
            let sdk = gradle_sdk(&project.root, &settings, effective_sdk(resolved, &project.root).map(|(dir, _)| dir));
            report_after_sync(sdk.as_deref(), !modules.is_empty(), &platforms)
        });
    let mut reported = REPORTED.lock().unwrap_or_else(|e| e.into_inner());
    // Closed, or restricted meanwhile.
    if project.closed.is_cancelled() || (report.is_some() && !project.is_trusted()) {
        return;
    }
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
        std::fs::write(root.join("settings.gradle"), "").unwrap();
        let mut settings = Settings::default();
        assert_eq!(detect(true, &root, &cache, &settings).flatten(), None, "a plain project gets nothing");
        // Escaped as Android Studio writes it (`C\:\\Users\\…` on Windows).
        let escaped = sdk.display().to_string().replace('\\', "\\\\").replace(':', "\\:");
        std::fs::write(root.join("local.properties"), format!("sdk.dir={escaped}\n")).unwrap();
        assert_eq!(detect(true, &root, &cache, &settings).flatten(), Some((sdk.clone(), SdkSource::LocalProperties)));
        assert_eq!(detect(false, &root, &cache, &settings), None, "untrusted: its `PATH` must not change");
        let chosen = dir.path().join("chosen-sdk");
        settings.languages.android.sdk = chosen.to_string_lossy().into_owned();
        assert_eq!(detect(true, &root, &cache, &settings).flatten(), Some((chosen, SdkSource::Setting)));
    }

    #[test]
    fn only_linked_builds_make_an_android_project() {
        let dir = tempfile::tempdir().unwrap();
        let (root, outside) = (dir.path().join("ws"), dir.path().join("outside"));
        for (build, script) in [
            (root.join("jvm"), ""),
            (root.join("demo"), "id 'com.android.library'"),
            (outside, "id 'com.android.application'"),
        ] {
            std::fs::create_dir_all(&build).unwrap();
            std::fs::write(build.join("build.gradle"), script).unwrap();
        }
        let cache = dir.path().join("cache");
        let android = |linked: Option<&str>| {
            let mut settings = Settings::default();
            settings.languages.java.gradle.linked_projects = linked.map(|dir| vec![dir.into()]);
            is_android(&root, &cache, &settings)
        };
        assert!(android(None), "every build found");
        assert!(!android(Some("jvm")), "`demo` is not linked");
        assert!(android(Some("../outside")));
    }

    #[test]
    fn commented_out_plugins_do_not_count() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("build.gradle.kts");
        let android = || is_android(dir.path(), dir.path(), &Settings::default());
        std::fs::write(&script, "// id(\"com.android.application\")\n/* alias(libs.plugins.android.library) */")
            .unwrap();
        assert!(!android());
        std::fs::write(&script, "maven(\"https://m.example\") // it's\nid(\"com.android.application\")").unwrap();
        assert!(android(), "the `//` of an address starts no comment");
    }

    #[test]
    fn gradle_takes_sdk_dir_over_every_other_sdk() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut settings = Settings::default();
        settings.languages.android.sdk = "/chosen".into();
        let chosen = || Some(PathBuf::from("/chosen"));
        // A Flutter project: its Gradle build and `local.properties` are in `android/`.
        std::fs::create_dir_all(root.join("android")).unwrap();
        std::fs::write(root.join("android/build.gradle"), "").unwrap();
        assert_eq!(gradle_sdk(root, &settings, chosen()), chosen());
        std::fs::write(root.join("android/local.properties"), "sdk.dir=sdk\n").unwrap();
        assert_eq!(gradle_sdk(root, &settings, chosen()), Some(root.join("android/sdk")));
        assert_eq!(resolve(root, &settings).unwrap().1, SdkSource::Setting);
        let detected = detect(true, root, &root.join("cache"), &Settings::default()).unwrap();
        assert_eq!(detected, Some((root.join("android/sdk"), SdkSource::LocalProperties)));
    }

    /// A trusted Android project open in a host whose notifications are collected.
    fn opened(base: &Path) -> (crate::Host, std::sync::Arc<Project>, std::sync::Arc<Mutex<Vec<String>>>) {
        struct Titles(std::sync::Arc<Mutex<Vec<String>>>);
        impl ide_core::EventSink for Titles {
            fn emit(&self, event: IdeEvent) {
                if let IdeEvent::Notify { title, .. } = event {
                    self.0.lock().unwrap().push(title);
                }
            }
        }
        let root = base.join("p");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("build.gradle"), "plugins { id 'com.android.application' }").unwrap();
        // An SDK without `platform-tools`.
        std::fs::write(root.join("local.properties"), "sdk.dir=sdk\n").unwrap();
        let titles = std::sync::Arc::new(Mutex::new(Vec::new()));
        let sink = titles.clone();
        let host = crate::Host::new(crate::HostConfig {
            sink_for: Box::new(move |_| std::sync::Arc::new(Titles(sink.clone()))),
            ..crate::HostConfig::for_test(base)
        });
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        (host, project, titles)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_closed_project_stores_no_sdk() {
        let dir = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(dir.path()).unwrap();
        let (host, project, _) = opened(&base);
        let stored = || !ide_core::project_env::for_dir(&project.root).is_empty();
        assert!(stored(), "applied while it opened");
        host.close_project("main");
        assert!(!stored());
        assert!(!apply(&project), "a sync's update finishing after the close");
        assert!(!stored());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn overlapping_trust_changes_leave_the_last_ones_sdk() {
        let dir = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(dir.path()).unwrap();
        let (host, project, _) = opened(&base);
        let trust = |on: bool| {
            project.trusted.store(on, std::sync::atomic::Ordering::Release);
            apply(&project);
        };
        for _ in 0..200 {
            trust(true);
            std::thread::scope(|s| {
                s.spawn(|| apply(&project));
                s.spawn(|| trust(false));
            });
            assert!(ide_core::project_env::for_dir(&project.root).is_empty(), "untrusted");
        }
        host.close_project("main");
    }

    /// Every combination of the project's own sources: what its children, its agent worktrees, the
    /// settings page and Gradle take. (The IDE's environment and the default folder, which apply
    /// when none of these names an SDK: `ide_android` `sdk_resolution_order`.)
    #[tokio::test(flavor = "multi_thread")]
    async fn sdk_precedence_of_setting_sdk_dir_and_envrc() {
        use ide_core::project_env;
        use ide_workspace::settings::SettingsScope::Project as Scope;
        let dir = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(dir.path()).unwrap();
        let (host, project, _) = opened(&base);
        let root = project.root.clone();
        let worktrees = project.agents.worktrees_dir().to_path_buf();
        let home = |dir: &Path| {
            let vars = project_env::android_vars(dir);
            assert!(vars.iter().all(|(_, v)| *v == vars[0].1), "{vars:?}");
            vars.first().map(|(_, v)| PathBuf::from(v))
        };
        let (setting, sdk_dir, envrc) = (base.join("setting"), root.join("sdk"), base.join("envrc"));
        for case in 0..8 {
            let [s, p, e] = [case & 4 != 0, case & 2 != 0, case & 1 != 0];
            let value = if s { setting.to_string_lossy().into_owned() } else { String::new() };
            project.settings.set(Scope, "languages.android.sdk", serde_json::json!(value)).unwrap();
            let text = if p { "sdk.dir=sdk\n" } else { "x=1\n" };
            std::fs::write(root.join("local.properties"), text).unwrap();
            // `ANDROID_SDK_ROOT` alone, for every other case with an `.envrc`.
            let var = if p { "ANDROID_SDK_ROOT" } else { "ANDROID_HOME" };
            let changes = if e { vec![(var.into(), Some(envrc.clone().into_os_string()))] } else { Vec::new() };
            project_env::set(&root, changes);
            apply(&project);
            // What this machine's environment or default folder gives.
            let machine = resolve(&base.join("none"), &Settings::default()).map(|(dir, _)| dir);
            let expected = match (s, p, e) {
                (true, ..) => Some(setting.clone()),
                (_, _, true) => Some(envrc.clone()),
                (_, true, _) => Some(sdk_dir.clone()),
                _ => machine,
            };
            let name = format!("setting {s}, sdk.dir {p}, .envrc {e}");
            assert_eq!(home(&root), expected, "children: {name}");
            assert_eq!(home(&worktrees), expected, "worktrees: {name}");
            let status = status(&project);
            assert_eq!(status.path.as_ref().map(PathBuf::from), expected, "status: {name}");
            assert_eq!(status.applied, expected.is_some(), "{name}");
            let gradle = (p && (s || e)).then(|| sdk_dir.clone());
            assert_eq!(status.gradle_path.map(PathBuf::from), gradle, "Gradle: {name}");
            // The `.envrc` goes: the next source applies without another `apply`.
            project_env::remove(&root);
            let next = if s || !e {
                expected
            } else if p {
                Some(sdk_dir.clone())
            } else {
                resolve(&root, &Settings::default()).map(|(d, _)| d)
            };
            assert_eq!((home(&root), home(&worktrees)), (next.clone(), next), "no .envrc: {name}");
        }
        host.close_project("main");
        assert_eq!((home(&root), home(&worktrees)), (None, None), "closed");
        let project = host.open_project("main", &root).unwrap();
        assert_eq!(home(&root), Some(setting), "opened again");
        host.trust.decide(&root, false, false).unwrap();
        project.trusted.store(false, std::sync::atomic::Ordering::Release);
        apply(&project);
        assert_eq!((home(&root), home(&worktrees)), (None, None), "restricted");
        assert!(!status(&project).applied);
        host.close_project("main");
    }

    #[test]
    fn one_folder_written_in_two_ways_is_no_other_sdk() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("sdk/x")).unwrap();
        let sdk = dir.path().join("sdk");
        assert!(same_dir(&sdk, &sdk.join("x/..")));
        assert!(!same_dir(&sdk, &sdk.join("x")));
        assert!(!same_dir(&dir.path().join("a"), &dir.path().join("b")), "neither exists");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&sdk, dir.path().join("link")).unwrap();
            assert!(same_dir(&sdk, &dir.path().join("link")));
        }
        #[cfg(windows)]
        assert!(same_dir(&sdk, &dir.path().join("SDK")));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn linking_an_android_build_applies_its_sdk_also_outside_the_project() {
        let dir = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(dir.path()).unwrap();
        let (root, outside) = (base.join("ws"), base.join("outside"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("build.gradle"), "plugins { id 'java' }").unwrap();
        std::fs::write(outside.join("build.gradle"), "plugins { id 'com.android.application' }").unwrap();
        std::fs::write(outside.join("local.properties"), "sdk.dir=sdk\n").unwrap();
        let host = crate::Host::new(crate::HostConfig::for_test(&base));
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        assert!(ide_core::project_env::android_vars(&root).is_empty(), "a JVM project");
        let linked = |paths: Vec<String>| crate::ops::build::gradle_link_projects(&host, "main", paths);
        let model = linked(vec!["../outside".into()]).await.unwrap();
        let sdk = outside.join("sdk").to_string_lossy().into_owned();
        assert_eq!(ide_core::project_env::android_vars(&root)[0], ("ANDROID_HOME", sdk.clone().into()));
        let homes: Vec<_> = model.gradle.iter().map(|g| g.env.get("ANDROID_HOME").cloned()).collect();
        assert_eq!(
            homes.iter().flatten().collect::<Vec<_>>(),
            [&sdk],
            "only the build outside needs it passed: {homes:?}"
        );
        assert!(ide_core::project_env::for_dir(&outside).is_empty(), "no environment for the folder itself");
        drop(project);
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_problem_is_reported_once_each_time_the_project_is_open() {
        let dir = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(dir.path()).unwrap();
        let (host, project, titles) = opened(&base);
        let count = || titles.lock().unwrap().iter().filter(|t| *t == "Android SDK components missing").count();
        let cache = serde_json::json!({ "hash": "", "at_ms": 1.0, "error": null, "tasks": [], "projects": [
            { "path": ":", "dir": project.root, "android": { "type": "application", "compileSdk": "android-36" } },
        ]});
        std::fs::create_dir_all(project.build_cache_dir()).unwrap();
        std::fs::write(project.build_cache_dir().join("gradle.json"), cache.to_string()).unwrap();
        after_gradle_sync(&project, false).await;
        after_gradle_sync(&project, false).await;
        assert_eq!(count(), 1, "the second sync stays quiet");
        host.close_project("main");
        after_gradle_sync(&project, false).await;
        assert_eq!(count(), 1, "closed");
        let project = host.open_project("main", &project.root).unwrap();
        after_gradle_sync(&project, false).await;
        assert_eq!(count(), 2, "opened again");
        host.close_project("main");
    }

    #[test]
    fn a_missing_sdk_is_reported_even_when_the_sync_found_no_module() {
        assert_eq!(report_after_sync(None, false, &[]).unwrap().0, "Android SDK not found");
        let empty = tempfile::tempdir().unwrap();
        assert_eq!(report_after_sync(Some(empty.path()), false, &[]), None);
        assert!(report_after_sync(Some(&empty.path().join("typo")), false, &[]).is_some(), "a folder that isn't there");
        assert_eq!(report_after_sync(Some(empty.path()), true, &[]).unwrap().0, "Android SDK components missing");
    }

    #[test]
    fn a_project_without_a_gradle_build_is_not_android() {
        let dir = tempfile::tempdir().unwrap();
        let (root, cache) = (dir.path().join("p"), dir.path().join("cache"));
        std::fs::create_dir_all(root.join("android")).unwrap();
        std::fs::write(root.join("local.properties"), "sdk.dir=/opt/android\n").unwrap();
        let mut settings = Settings::default();
        assert_eq!(detect(true, &root, &cache, &settings), None, "its files are not even read");
        // Flutter and React Native keep the Gradle build in a subfolder.
        std::fs::remove_file(root.join("local.properties")).unwrap();
        std::fs::write(root.join("android/build.gradle"), "classpath 'com.android.tools.build:gradle:8.13.2'").unwrap();
        ide_build::gradle::forget_build_dirs(&root);
        assert!(detect(true, &root, &cache, &settings).is_some());
        // The setting names an SDK for any project.
        std::fs::remove_file(root.join("android/build.gradle")).unwrap();
        ide_build::gradle::forget_build_dirs(&root);
        assert_eq!(detect(true, &root, &cache, &settings), None);
        settings.languages.android.sdk = "/opt/android".into();
        assert!(detect(true, &root, &cache, &settings).is_some());
    }

    #[test]
    fn a_module_build_script_makes_an_android_project_before_any_sync() {
        let dir = tempfile::tempdir().unwrap();
        let (root, cache) = (dir.path().join("p"), dir.path().join("cache"));
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(root.join("settings.gradle.kts"), "include(\":app\")").unwrap();
        assert!(!is_android(&root, &cache, &Settings::default()));
        std::fs::write(root.join("app/build.gradle.kts"), r#"plugins { id("com.android.application") }"#).unwrap();
        assert!(is_android(&root, &cache, &Settings::default()));
        std::fs::create_dir_all(root.join("build/x")).unwrap();
        std::fs::remove_file(root.join("app/build.gradle.kts")).unwrap();
        std::fs::write(root.join("build/build.gradle.kts"), r#"plugins { id("com.android.application") }"#).unwrap();
        assert!(!is_android(&root, &cache, &Settings::default()), "build output is not a module");
    }

    #[test]
    fn nested_included_modules_and_catalog_aliases_make_an_android_project() {
        let dir = tempfile::tempdir().unwrap();
        let (root, cache) = (dir.path().join("p"), dir.path().join("cache"));
        std::fs::create_dir_all(root.join("feature/app")).unwrap();
        std::fs::write(
            root.join("settings.gradle.kts"),
            "rootProject.name = \"p\"\ninclude(\":feature:app\", \":lib\")",
        )
        .unwrap();
        let module = root.join("feature/app/build.gradle.kts");
        std::fs::write(&module, r#"plugins { id("com.android.application") }"#).unwrap();
        assert!(is_android(&root, &cache, &Settings::default()), "a module two folders down");
        // An alias whose name says nothing about Android, resolved through the catalog.
        std::fs::write(&module, "plugins { alias(libs.plugins.mobile.app) }").unwrap();
        assert!(!is_android(&root, &cache, &Settings::default()), "no catalog yet");
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::write(
            root.join("gradle/libs.versions.toml"),
            "[plugins]\nmobile-app = { id = \"com.android.application\", version = \"8.13.2\" }\njvm = \"org.jetbrains.kotlin.jvm:2.3.0\"\n",
        )
        .unwrap();
        assert!(is_android(&root, &cache, &Settings::default()));
        std::fs::write(&module, "plugins { alias(libs.plugins.jvm) }").unwrap();
        assert!(!is_android(&root, &cache, &Settings::default()), "a catalog alias of another plugin");
        assert_eq!(included_dirs(r#"include(":a:b", "c", ":../x")"#).collect::<Vec<_>>(), [PathBuf::from("a/b")]);
        // An apostrophe in a comment opens no literal; each literal closes on its own quote.
        let commented = "// don't edit\n/* it's */ include(\":feature:app\", ':lib:x')\ninclude \"it's:odd\"";
        assert_eq!(
            included_dirs(&without_comments(commented)).collect::<Vec<_>>(),
            [PathBuf::from("feature/app"), PathBuf::from("lib/x")]
        );
        // An escaped quote doesn't close its literal.
        let escaped = "val quote = \"\\\"\"\ninclude(\":feature:app\")";
        assert_eq!(included_dirs(escaped).collect::<Vec<_>>(), [PathBuf::from("feature/app")]);
    }

    #[test]
    fn the_envrc_sdk_wins_over_everything_but_the_setting() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("envrc-project");
        let (props, envrc) = (dir.path().join("props-sdk"), dir.path().join("envrc-sdk"));
        let from_props = Some((props.clone(), SdkSource::LocalProperties));
        assert_eq!(effective_sdk(from_props.clone(), &root), from_props, "no .envrc");
        ide_core::project_env::set(&root, vec![("ANDROID_SDK_ROOT".into(), Some(envrc.clone().into_os_string()))]);
        assert_eq!(effective_sdk(from_props, &root), Some((envrc.clone(), SdkSource::Environment("ANDROID_SDK_ROOT"))));
        assert_eq!(effective_sdk(None, &root), Some((envrc, SdkSource::Environment("ANDROID_SDK_ROOT"))));
        let chosen = Some((props, SdkSource::Setting));
        assert_eq!(effective_sdk(chosen.clone(), &root), chosen, "an explicit setting wins");
        ide_core::project_env::remove_all(&root);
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
        assert!(is_sdk_key("languages.java.gradle.linkedProjects") && is_sdk_key("languages.java"));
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
        let q = if cfg!(windows) { '\'' } else { '"' };
        assert!(body.contains(&format!("{q}platforms;android-36{q}")), "{body}");
        std::fs::create_dir_all(dir.path().join("platform-tools")).unwrap();
        let adb = if cfg!(windows) { "adb.exe" } else { "adb" };
        std::fs::write(dir.path().join("platform-tools").join(adb), "").unwrap();
        std::fs::create_dir_all(dir.path().join("platforms/android-36")).unwrap();
        std::fs::write(dir.path().join("platforms/android-36/android.jar"), "").unwrap();
        assert_eq!(problem(Some(dir.path()), &["android-36".into()]), None);
    }
}
