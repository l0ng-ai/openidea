//! The project's Android SDK (`languages.android.sdk`, else detected): every child started in an
//! Android project gets it through [`ide_core::project_env`] as `ANDROID_HOME` and
//! `ANDROID_SDK_ROOT`, with `platform-tools` first on `PATH` — Gradle, kotlin-lsp, jdtls, runs and
//! terminals. After a Gradle sync, a missing SDK, `platform-tools` or compile platform is reported
//! with the `sdkmanager` command that installs it.

#[cfg(unix)]
pub(crate) mod kotlin;

use crate::project::Project;
use ide_android::SdkSource;
use ide_core::IdeEvent;
use ide_core::event::NotifyLevel;
use ide_core::project_env::AndroidSdk;
use ide_core::settings::Settings;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

/// `sdk.dir` of the `local.properties` beside the project's Gradle build: the root's, or the one in
/// `android/` of a Flutter or React Native project.
fn properties_sdk(root: &Path, settings: &Settings) -> Option<PathBuf> {
    ide_build::gradle::linked_dirs_cached(root, &settings.languages.java.gradle).iter().find_map(|dir| {
        let build = root.join(dir);
        let text = std::fs::read_to_string(build.join("local.properties")).ok()?;
        Some(build.join(ide_android::sdk_dir(&text)?))
    })
}

/// Whether the project's own settings name an SDK: it wants one even where no Android plugin is
/// found (one applied by a convention plugin). The global setting says nothing about a project.
fn names_own_sdk(project: &Project) -> bool {
    let own = project.settings.layer(ide_workspace::settings::SettingsScope::Project);
    !own.languages.android.sdk.trim().is_empty()
}

/// Whether `root` is an Android project: one of its linked Gradle builds is an Android build
/// ([`ide_build::gradle_build_is_android`]). A successful sync's answer stands while the project
/// opens or its settings change, so a build without Android reads no script then; before a sync
/// (`trust_sync` off) the scripts count, as AGP needs the SDK to configure the build at all. A
/// `local.properties` doesn't: Gradle reads its `sdk.dir` itself. A project without a Gradle
/// build is none, and no file is read to tell.
fn is_android(root: &Path, cache: &Path, settings: &Settings, trust_sync: bool) -> bool {
    ide_build::gradle::linked_dirs_cached(root, &settings.languages.java.gradle)
        .iter()
        .any(|dir| ide_build::gradle_build_is_android(root, cache, dir, trust_sync))
}

/// `Some` for a trusted Android project, with the SDK its children get when one is found. Only a
/// trusted project's: the setting and `local.properties` live in the repository, and
/// `platform-tools` goes first on `PATH`.
fn detect(project: &Project, settings: &Settings, trust_sync: bool) -> Option<Option<(PathBuf, SdkSource)>> {
    let trusted = project.is_trusted() && !project.light;
    detect_in(trusted, names_own_sdk(project), &project.root, &project.build_cache_dir(), settings, trust_sync)
}

fn detect_in(
    trusted: bool,
    own_sdk: bool,
    root: &Path,
    cache: &Path,
    settings: &Settings,
    trust_sync: bool,
) -> Option<Option<(PathBuf, SdkSource)>> {
    (trusted && (own_sdk || is_android(root, cache, settings, trust_sync))).then(|| resolve(root, settings))
}

fn resolve(root: &Path, settings: &Settings) -> Option<(PathBuf, SdkSource)> {
    let setting = &settings.languages.android.sdk;
    let properties = if setting.trim().is_empty() { properties_sdk(root, settings) } else { None };
    ide_android::resolve_sdk(setting, root, properties, |k| ide_core::process::host_var_os(k))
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

/// The SDK folder whose `adb` and `emulator` the device chooser runs: the one Settings › Android
/// shows. `None` unless it exists and the project is trusted, since the repository can name it.
/// Reads no build script; asked for only once a sync reported Android modules.
pub fn tools_sdk(project: &Project) -> Option<PathBuf> {
    let trusted = project.is_trusted() && !project.light;
    tools_sdk_in(trusted, &project.root, &project.settings.effective())
}

fn tools_sdk_in(trusted: bool, root: &Path, settings: &Settings) -> Option<PathBuf> {
    let (dir, _) = trusted.then(|| effective_sdk(resolve(root, settings), root)).flatten()?;
    dir.is_dir().then_some(dir)
}

/// The SDK Gradle builds with: AGP takes `sdk.dir` of `local.properties` over the environment its
/// children get, so over the setting and the `.envrc` too.
fn gradle_sdk(root: &Path, settings: &Settings, effective: Option<PathBuf>) -> Option<PathBuf> {
    properties_sdk(root, settings).or(effective)
}

/// Whether two paths name one folder, however they are written (a link, `..`, the case on Windows).
fn same_dir(a: &Path, b: &Path) -> bool {
    a == b || matches!((ide_core::canonicalize(a), ide_core::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

/// The lock of the project environment at `root`, which every window of that folder shares: held
/// while its SDK is found and stored, so that overlapping changes apply one at a time (the last one
/// counts) and closing the project either waits and clears it ([`project_closed`]) or keeps it
/// from being stored. Other projects don't wait.
fn root_lock(root: &Path) -> Arc<Mutex<()>> {
    static LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = LazyLock::new(Default::default);
    LOCKS.lock().unwrap_or_else(|e| e.into_inner()).entry(root.to_path_buf()).or_default().clone()
}

/// Once `project.closed` is cancelled and before its environment is cleared: lets a running
/// [`apply`] finish, and forgets the last report, so the next time the project opens starts anew.
pub fn project_closed(project: &Project) {
    drop(root_lock(&project.root).lock().unwrap_or_else(|e| e.into_inner()));
    if let Some(reported) = REPORTED.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        reported.remove(&project.root);
    }
}

/// Applies the project's Android SDK to its environment, or clears it; returns whether it changed.
/// Whether the project is an Android one is what its last successful Gradle sync says.
pub fn apply(project: &Project) -> bool {
    apply_with(project, true)
}

/// [`apply`] right before a Gradle sync: a build script that names an Android plugin since the last
/// sync counts already, as AGP needs the SDK to configure the build.
pub fn apply_before_sync(project: &Project) -> bool {
    apply_with(project, false)
}

fn apply_with(project: &Project, trust_sync: bool) -> bool {
    // A window of loose files has no environment, and its folder may be a project's.
    if project.light {
        return false;
    }
    // One at a time per folder, each reading the trust and the settings afresh.
    let lock = root_lock(&project.root);
    let _held = lock.lock().unwrap_or_else(|e| e.into_inner());
    let settings = project.settings.effective();
    let to_sdk = |(dir, source): (PathBuf, SdkSource)| AndroidSdk {
        dir: dir.into_os_string(),
        explicit: source == SdkSource::Setting,
    };
    let detected = detect(project, &settings, trust_sync);
    let android = detected.is_some();
    let resolved = detected.flatten();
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
    /// Whether the project's children get it: a trusted Android project's do, from the next sync
    /// when `local.properties` changed.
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
    let platforms = ide_build::android_compile_platforms(&project.root, &cache, &settings.languages.java.gradle);
    let gradle = properties_sdk(&project.root, &settings).filter(|dir| !same_dir(dir, &sdk));
    let used = gradle.as_ref().unwrap_or(&sdk);
    let missing = ide_android::missing_packages(used, &platforms);
    let install_command = (!missing.is_empty()).then(|| ide_android::sdkmanager_command(used, &missing)).flatten();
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
        applied: ide_core::project_env::android_vars(&project.root)
            .first()
            .is_some_and(|(_, applied)| same_dir(&project.root.join(applied), &sdk)),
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
    let (path, packages) = (sdk.display(), missing.join(", "));
    let body = match ide_android::sdkmanager_command(sdk, &missing) {
        Some(command) => format!("The Android SDK at {path} lacks {packages}. Install with: {command}"),
        None => format!("The Android SDK at {path} lacks {packages}."),
    };
    Some(("Android SDK components missing", body))
}

/// After a Gradle sync: applies the SDK (an Android module may have appeared) and reports what it lacks.
pub async fn after_gradle_sync(project: &Project) {
    apply_and_restart(project).await;
    let settings = project.settings.effective();
    let cache = project.build_cache_dir();
    let platforms = ide_build::android_compile_platforms(&project.root, &cache, &settings.languages.java.gradle);
    let detected = detect(project, &settings, true);
    let android = detected.is_some() || !platforms.is_empty();
    let report = detected.and_then(|resolved| {
        // The `.envrc` may set an SDK the host resolves none for.
        let sdk = gradle_sdk(&project.root, &settings, effective_sdk(resolved, &project.root).map(|(dir, _)| dir));
        // A failed first sync reports no module: what every project needs is checked all the same.
        problem(sdk.as_deref(), &platforms)
    });
    let mut reported = REPORTED.lock().unwrap_or_else(|e| e.into_inner());
    // Closed, or restricted meanwhile.
    if project.closed.is_cancelled() || (report.is_some() && !project.is_trusted()) {
        return;
    }
    if android {
        // The compile SDKs the synced modules need, and so what the SDK lacks, may have changed.
        project.sink.emit(IdeEvent::AndroidSdkChanged { root: project.root.clone().into() });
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
    fn device_tools_come_from_the_shown_sdk_of_a_trusted_project_only() {
        let dir = tempfile::tempdir().unwrap();
        let (root, sdk) = (dir.path().join("p"), dir.path().join("sdk"));
        std::fs::create_dir_all(root.join("android")).unwrap();
        std::fs::create_dir_all(&sdk).unwrap();
        std::fs::write(root.join("android/settings.gradle"), "").unwrap();
        std::fs::write(root.join("android/local.properties"), "sdk.dir=../../sdk\n").unwrap();
        let mut settings = Settings::default();
        settings.languages.java.gradle.linked_projects = Some(vec!["android".into()]);
        let found = tools_sdk_in(true, &root, &settings).expect("the linked build's local.properties");
        assert!(same_dir(&found, &sdk));
        assert_eq!(tools_sdk_in(false, &root, &settings), None, "a restricted project can't pick the adb that runs");
        settings.languages.android.sdk = dir.path().join("gone").to_string_lossy().into_owned();
        assert_eq!(tools_sdk_in(true, &root, &settings), None, "a missing SDK has no tools");
    }

    #[test]
    fn only_a_trusted_android_project_gets_an_sdk() {
        let dir = tempfile::tempdir().unwrap();
        let (root, cache, sdk) = (dir.path().join("p"), dir.path().join("cache"), dir.path().join("sdk"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("settings.gradle"), "").unwrap();
        let mut settings = Settings::default();
        assert_eq!(
            detect_in(true, false, &root, &cache, &settings, true).flatten(),
            None,
            "a plain project gets nothing"
        );
        std::fs::write(root.join("build.gradle"), "id 'com.android.application'").unwrap();
        // Escaped as Android Studio writes it (`C\:\\Users\\…` on Windows).
        let escaped = sdk.display().to_string().replace('\\', "\\\\").replace(':', "\\:");
        std::fs::write(root.join("local.properties"), format!("sdk.dir={escaped}\n")).unwrap();
        assert_eq!(
            detect_in(true, false, &root, &cache, &settings, true).flatten(),
            Some((sdk.clone(), SdkSource::LocalProperties))
        );
        assert_eq!(
            detect_in(false, true, &root, &cache, &settings, true),
            None,
            "untrusted: its `PATH` must not change"
        );
        let chosen = dir.path().join("chosen-sdk");
        settings.languages.android.sdk = chosen.to_string_lossy().into_owned();
        assert_eq!(
            detect_in(true, false, &root, &cache, &settings, true).flatten(),
            Some((chosen, SdkSource::Setting))
        );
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
            is_android(&root, &cache, &settings, true)
        };
        assert!(android(None), "every build found");
        assert!(!android(Some("jvm")), "`demo` is not linked");
        assert!(android(Some("../outside")));
    }

    #[test]
    fn commented_out_plugins_do_not_count() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("build.gradle.kts");
        let android = || is_android(dir.path(), dir.path(), &Settings::default(), true);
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
        std::fs::write(root.join("android/build.gradle"), "id 'com.android.application'").unwrap();
        let detected = detect_in(true, false, root, &root.join("cache"), &Settings::default(), true).unwrap();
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
        let base = ide_core::canonicalize(dir.path()).unwrap();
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
        let base = ide_core::canonicalize(dir.path()).unwrap();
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
        let base = ide_core::canonicalize(dir.path()).unwrap();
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
        // An edited `local.properties` reaches the children with the next sync.
        project.settings.set(Scope, "languages.android.sdk", serde_json::json!("")).unwrap();
        for (text, applied) in [("sdk.dir=sdk\n", true), ("sdk.dir=sdk-b\n", false)] {
            std::fs::write(root.join("local.properties"), text).unwrap();
            if applied {
                apply(&project);
            }
            assert_eq!(status(&project).applied, applied, "{text}");
        }
        apply(&project);
        assert!(status(&project).applied);
        project.settings.set(Scope, "languages.android.sdk", serde_json::json!(setting)).unwrap();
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

    #[tokio::test(flavor = "multi_thread")]
    async fn the_global_sdk_reaches_android_projects_only() {
        use ide_workspace::settings::SettingsScope;
        let dir = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(dir.path()).unwrap();
        let host = crate::Host::new(crate::HostConfig::for_test(&base));
        let (global, own) = (base.join("global-sdk"), base.join("own-sdk"));
        for (name, script, expected) in
            [("jvm", "id 'java'", None), ("app", "id 'com.android.library'", Some(global.clone()))]
        {
            let root = base.join(name);
            std::fs::create_dir_all(&root).unwrap();
            std::fs::write(root.join("build.gradle"), script).unwrap();
            host.trust.decide(&root, true, false).unwrap();
            let project = host.open_project("main", &root).unwrap();
            let home = || ide_core::project_env::android_vars(&root).first().map(|(_, v)| PathBuf::from(v));
            project.settings.set(SettingsScope::Global, "languages.android.sdk", serde_json::json!(global)).unwrap();
            apply(&project);
            assert_eq!(home(), expected, "{name}");
            assert_eq!(status(&project).applied, expected.is_some(), "{name}");
            project.settings.set(SettingsScope::Project, "languages.android.sdk", serde_json::json!(own)).unwrap();
            apply(&project);
            assert_eq!(home(), Some(own.clone()), "{name}: its own setting");
            host.close_project("main");
        }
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
        let base = ide_core::canonicalize(dir.path()).unwrap();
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
        // Compared as paths: the parts may be joined by either separator on Windows.
        let sdk = outside.join("sdk");
        let (var, home) = ide_core::project_env::android_vars(&root).swap_remove(0);
        assert_eq!((var, PathBuf::from(home)), ("ANDROID_HOME", sdk.clone()));
        let homes: Vec<_> = model.gradle.iter().filter_map(|g| g.env.get("ANDROID_HOME").map(PathBuf::from)).collect();
        assert_eq!(homes, [sdk], "only the build outside needs it passed");
        assert!(ide_core::project_env::for_dir(&outside).is_empty(), "no environment for the folder itself");
        drop(project);
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_problem_is_reported_once_each_time_the_project_is_open() {
        let dir = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(dir.path()).unwrap();
        let (host, project, titles) = opened(&base);
        let count = || titles.lock().unwrap().iter().filter(|t| *t == "Android SDK components missing").count();
        let cache = serde_json::json!({ "hash": "", "at_ms": 1.0, "error": null, "tasks": [], "projects": [
            { "path": ":", "dir": project.root, "android": { "type": "application", "compileSdk": "android-36" } },
        ]});
        std::fs::create_dir_all(project.build_cache_dir()).unwrap();
        std::fs::write(project.build_cache_dir().join("gradle.json"), cache.to_string()).unwrap();
        after_gradle_sync(&project).await;
        after_gradle_sync(&project).await;
        assert_eq!(count(), 1, "the second sync stays quiet");
        host.close_project("main");
        after_gradle_sync(&project).await;
        assert_eq!(count(), 1, "closed");
        let project = host.open_project("main", &project.root).unwrap();
        after_gradle_sync(&project).await;
        assert_eq!(count(), 2, "opened again");
        host.close_project("main");
    }

    #[test]
    fn a_missing_sdk_is_reported_even_when_the_sync_found_no_module() {
        assert_eq!(problem(None, &[]).unwrap().0, "Android SDK not found");
        let dir = tempfile::tempdir().unwrap();
        let (title, body) = problem(Some(dir.path()), &[]).unwrap();
        assert_eq!(title, "Android SDK components missing");
        assert!(body.contains("lacks platform-tools."), "no platform without a module: {body}");
        assert!(problem(Some(&dir.path().join("typo")), &[]).is_some(), "a folder that isn't there");
    }

    #[test]
    fn a_project_without_a_gradle_build_is_not_android() {
        let dir = tempfile::tempdir().unwrap();
        let (root, cache) = (dir.path().join("p"), dir.path().join("cache"));
        std::fs::create_dir_all(root.join("android")).unwrap();
        std::fs::write(root.join("local.properties"), "sdk.dir=/opt/android\n").unwrap();
        let mut settings = Settings::default();
        assert_eq!(detect_in(true, false, &root, &cache, &settings, true), None, "its files are not even read");
        // Flutter and React Native keep the Gradle build in a subfolder.
        std::fs::remove_file(root.join("local.properties")).unwrap();
        std::fs::write(root.join("android/build.gradle"), "classpath 'com.android.tools.build:gradle:8.13.2'").unwrap();
        ide_build::gradle::forget_build_dirs(&root);
        assert!(detect_in(true, false, &root, &cache, &settings, true).is_some());
        // The project's own setting asks for an SDK whatever its builds are.
        std::fs::remove_file(root.join("android/build.gradle")).unwrap();
        ide_build::gradle::forget_build_dirs(&root);
        assert_eq!(detect_in(true, false, &root, &cache, &settings, true), None);
        settings.languages.android.sdk = "/opt/android".into();
        assert!(detect_in(true, true, &root, &cache, &settings, true).is_some());
        assert_eq!(
            detect_in(true, false, &root, &cache, &settings, true),
            None,
            "a global setting is no sign of Android"
        );
    }

    #[test]
    fn a_module_build_script_makes_an_android_project_before_any_sync() {
        let dir = tempfile::tempdir().unwrap();
        let (root, cache) = (dir.path().join("p"), dir.path().join("cache"));
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(root.join("settings.gradle.kts"), "include(\":app\")").unwrap();
        assert!(!is_android(&root, &cache, &Settings::default(), true));
        std::fs::write(root.join("app/build.gradle.kts"), r#"plugins { id("com.android.application") }"#).unwrap();
        assert!(is_android(&root, &cache, &Settings::default(), true));
        std::fs::create_dir_all(root.join("build/x")).unwrap();
        std::fs::remove_file(root.join("app/build.gradle.kts")).unwrap();
        std::fs::write(root.join("build/build.gradle.kts"), r#"plugins { id("com.android.application") }"#).unwrap();
        assert!(!is_android(&root, &cache, &Settings::default(), true), "build output is not a module");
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
        assert!(is_android(&root, &cache, &Settings::default(), true), "a module two folders down");
        // An alias whose name says nothing about Android, resolved through the catalog.
        std::fs::write(&module, "plugins { alias(libs.plugins.mobile.app) }").unwrap();
        assert!(!is_android(&root, &cache, &Settings::default(), true), "no catalog yet");
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::write(
            root.join("gradle/libs.versions.toml"),
            "[plugins]\nmobile-app = { id = \"com.android.application\", version = \"8.13.2\" }\njvm = \"org.jetbrains.kotlin.jvm:2.3.0\"\n",
        )
        .unwrap();
        assert!(is_android(&root, &cache, &Settings::default(), true));
        std::fs::write(&module, "plugins { alias(libs.plugins.jvm) }").unwrap();
        assert!(!is_android(&root, &cache, &Settings::default(), true), "a catalog alias of another plugin");
        // Beside the build, and in a folder of another name.
        std::fs::create_dir_all(dir.path().join("flat")).unwrap();
        std::fs::create_dir_all(root.join("elsewhere")).unwrap();
        let android = "id 'com.android.application'";
        for (settings, folder) in [
            ("includeFlat 'flat'", dir.path().join("flat")),
            ("include ':named'\nproject(':named').projectDir = file('elsewhere')", root.join("elsewhere")),
        ] {
            std::fs::remove_file(root.join("settings.gradle.kts")).ok();
            std::fs::write(root.join("settings.gradle"), settings).unwrap();
            assert!(!is_android(&root, &cache, &Settings::default(), true), "{settings}");
            std::fs::write(folder.join("build.gradle"), android).unwrap();
            assert!(is_android(&root, &cache, &Settings::default(), true), "{settings}");
        }
        // A sample the build does not include.
        std::fs::write(root.join("settings.gradle"), "// include ':elsewhere'\n").unwrap();
        assert!(!is_android(&root, &cache, &Settings::default(), true));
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
    fn only_an_android_plugin_makes_an_android_project() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Settings::default();
        std::fs::write(dir.path().join("build.gradle.kts"), r#"plugins { kotlin("jvm") }"#).unwrap();
        assert!(!is_android(dir.path(), dir.path(), &settings, true), "a plain JVM Gradle project");
        std::fs::write(dir.path().join("local.properties"), "apiKey=secret\n").unwrap();
        assert!(!is_android(dir.path(), dir.path(), &settings, true), "local.properties without sdk.dir");
        std::fs::write(dir.path().join("local.properties"), "sdk.dir=/opt/android\n").unwrap();
        assert!(!is_android(dir.path(), dir.path(), &settings, true), "Gradle reads its sdk.dir itself");
        std::fs::remove_file(dir.path().join("local.properties")).unwrap();
        std::fs::write(dir.path().join("build.gradle.kts"), r#"plugins { id("com.android.library") }"#).unwrap();
        assert!(is_android(dir.path(), dir.path(), &settings, true));
    }

    /// A successful sync that read the Android model answers for the project while it opens: a
    /// build without Android reads no script then. Right before a sync the scripts count again.
    #[test]
    fn a_synced_build_without_android_is_not_scanned_until_the_next_sync() {
        let dir = tempfile::tempdir().unwrap();
        let (root, cache) = (dir.path().join("p"), dir.path().join("cache"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("build.gradle"), "plugins { id 'java' }").unwrap();
        let settings = Settings::default();
        let write = |android: bool, projects: serde_json::Value| {
            let build_cache = ide_build::gradle::cache_dir(&cache, "");
            std::fs::create_dir_all(&build_cache).unwrap();
            let json = serde_json::json!({ "hash": "", "at_ms": 1.0, "error": null, "tasks": [],
                "resources": true, "test_tasks": true, "android": android, "projects": projects });
            std::fs::write(build_cache.join("gradle.json"), json.to_string()).unwrap();
        };
        let jvm = serde_json::json!([{ "path": ":", "dir": root }]);
        write(true, jvm.clone());
        // An Android plugin added since: the open project keeps the sync's answer, the next sync doesn't.
        std::fs::write(root.join("build.gradle"), "plugins { id 'com.android.application' }").unwrap();
        assert!(!is_android(&root, &cache, &settings, true), "the sync said no Android");
        assert!(is_android(&root, &cache, &settings, false), "before a sync the scripts count");
        write(false, jvm);
        assert!(is_android(&root, &cache, &settings, true), "a cache from before the Android model");
        write(true, serde_json::json!([{ "path": ":", "dir": root, "android": { "type": "application" } }]));
        std::fs::write(root.join("build.gradle"), "plugins { id 'java' }").unwrap();
        assert!(is_android(&root, &cache, &settings, true), "the sync reported an Android module");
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
