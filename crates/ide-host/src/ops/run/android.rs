//! Android App run configurations (`kind = "android"`): one per application module of the last
//! Gradle sync, following the module's selected build variant. ▶ goes through its phases here,
//! before the run's process starts: wait for the device to boot, build the variant with Gradle,
//! pick its APK for the device, install it and start the app. Each phase reports on the run
//! console and a failing one ends the run with its reason; Stop cancels the phase in progress.
//! The run's process then follows the app's process on the device, and Stop force-stops the app.
//!
//! The phases run where the project is (the host), as Gradle has to, and so does adb: the
//! serial of the device chosen in the title bar comes as `ANDROID_SERIAL`. The chooser lists the
//! desktop's devices, so the UI refuses these runs in remote development (`androidType.ts`).

use crate::Host;
use crate::project::Project;
use ide_android::run::{self as android, Launch};
use ide_android::{Adb, AdbEndpoint};
use ide_build::android::AndroidModule;
use ide_core::cli_process::{CliTool, Decoding, Stream};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_run::{DirectStop, OutputChunk, RunConfig};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The environment variable that carries the chosen device's serial (`androidDevices.ts`).
const SERIAL: &str = "ANDROID_SERIAL";
/// The adb source (`local` or `remote:<id>`) of the chosen device (`androidDevices.ts`).
const ADB_SOURCE: &str = "OPENIDEA_ADB_SOURCE";
/// Param a debug launch sets: the app waits for a debugger (`am start -D`).
pub(crate) const WAIT_FOR_DEBUGGER: &str = "waitForDebugger";

const GRADLE: CliTool = CliTool::new("Gradle", Decoding::ToolOutput);

/// The configuration of application module `module`: its options as `params`.
pub(crate) fn config(root: &Path, module: &AndroidModule) -> RunConfig {
    let name = match module.path.rsplit(':').next() {
        Some(last) if !last.is_empty() => last.to_owned(),
        _ => Path::new(&module.dir).file_name().map_or_else(|| "app".to_owned(), |n| n.to_string_lossy().into_owned()),
    };
    let dir = Path::new(&module.dir);
    let cwd = dir.strip_prefix(root).ok().filter(|d| !d.as_os_str().is_empty()).map(|d| d.into());
    let params = BTreeMap::from([
        (android::MODULE.to_owned(), module.path.clone()),
        (android::LAUNCH.to_owned(), "default".to_owned()),
        (android::INSTALL_FLAGS.to_owned(), android::DEFAULT_INSTALL_FLAGS.to_owned()),
    ]);
    RunConfig {
        id: format!("android:app:{}", module.path),
        name,
        kind: android::KIND.to_owned(),
        command: "adb".to_owned(),
        args: Vec::new(),
        cwd,
        env: BTreeMap::new(),
        detected: true,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: ide_run::RunExtras { params, ..Default::default() },
    }
}

/// `all` with a configuration for each application module of `project`'s last Gradle sync,
/// first (Android Studio selects the app), unless saved or removed under the same id.
pub(crate) fn add_configs(project: &Project, all: &mut Vec<RunConfig>) -> IdeResult<()> {
    let settings = project.settings.effective();
    let modules = ide_build::android_modules(&project.root, &project.build_cache_dir(), &settings);
    let suppressed = ide_run::load_suppressed_config_ids(&project.root)?;
    let found: Vec<RunConfig> = app_configs(&project.root, &modules)
        .into_iter()
        .filter(|c| !suppressed.contains(&c.id) && !all.iter().any(|u| u.id == c.id))
        .collect();
    all.splice(0..0, found);
    Ok(())
}

/// The configurations of `modules`' applications: none for libraries, dynamic features or tests.
fn app_configs(root: &Path, modules: &[AndroidModule]) -> Vec<RunConfig> {
    modules.iter().filter(|m| m.kind == "application").map(|m| config(root, m)).collect()
}

/// Application module `path` of the last sync, with the variant selected now.
fn app_module(modules: Vec<AndroidModule>, path: &str) -> IdeResult<AndroidModule> {
    let module = modules.into_iter().find(|m| m.path == path).ok_or_else(|| {
        IdeError::not_found(format!(
            "{path} is not an Android module of the last Gradle sync: reload the Gradle project, or choose another module"
        ))
    })?;
    if module.kind != "application" {
        return Err(IdeError::invalid(format!(
            "{path} is an Android {} module, not an app: it cannot be run",
            module.kind
        )));
    }
    Ok(module)
}

/// The folder of the Gradle build holding `module_dir`: the nearest one with a settings file.
fn build_root(module_dir: &Path, project_root: &Path) -> PathBuf {
    module_dir
        .ancestors()
        .take_while(|d| d.starts_with(project_root))
        .find(|d| ["settings.gradle", "settings.gradle.kts"].iter().any(|n| d.join(n).is_file()))
        .unwrap_or(project_root)
        .to_path_buf()
}

/// The Gradle command that runs `task` in `build_root`, with the project's Gradle and JDK
/// settings applied as a Gradle run configuration gets them.
fn gradle_command(project: &Project, build_root: &Path, task: &str) -> RunConfig {
    let wrapper = build_root.join(if cfg!(windows) { "gradlew.bat" } else { "gradlew" });
    let command = if wrapper.is_file() {
        wrapper.to_string_lossy().into_owned()
    } else if cfg!(windows) {
        "gradle.bat".to_owned()
    } else {
        "gradle".to_owned()
    };
    let mut gradle = RunConfig {
        id: String::new(),
        name: String::new(),
        kind: "gradle".to_owned(),
        command,
        args: vec![task.to_owned()],
        cwd: build_root.strip_prefix(&project.root).ok().filter(|d| !d.as_os_str().is_empty()).map(|d| d.into()),
        env: BTreeMap::new(),
        detected: true,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    };
    ide_sdk::apply::apply_to_run_configs(
        std::slice::from_mut(&mut gradle),
        &project.root,
        &project.settings.effective(),
    );
    gradle
}

/// An Android App configuration builds and runs adb on this computer, not on an SSH or container target.
pub(super) fn require_local(config: &RunConfig) -> IdeResult<()> {
    if config.kind == android::KIND && config.extras.target.as_deref().is_some_and(|t| !t.is_empty()) {
        return Err(IdeError::invalid(
            "Android App configurations run on this computer: choose This Computer as the run target",
        ));
    }
    Ok(())
}

/// What [`prepare`] works out before it touches the device.
struct Plan {
    project_root: PathBuf,
    serial: String,
    module: AndroidModule,
    build_root: PathBuf,
    /// The module's `layout.buildDirectory` as the sync reported it, else `<module>/build`.
    build_dir: PathBuf,
    gradle: RunConfig,
    launch: Launch,
    am_flags: Vec<String>,
    install_flags: Vec<String>,
    wait_for_debugger: bool,
    /// The adb source of the chosen device: `local`, or `remote:<id>` from the project's ADB sources.
    source: String,
}

fn plan(project: &Project, config: &RunConfig) -> IdeResult<Plan> {
    let params = &config.extras.params;
    let path = params.get(android::MODULE).map(|m| m.trim()).filter(|m| !m.is_empty()).unwrap_or(":app");
    let serial = config.env.get(SERIAL).map(|s| s.trim()).filter(|s| !s.is_empty()).ok_or_else(|| {
        IdeError::invalid(
            "No device is chosen: pick a phone, an emulator or a virtual device in the toolbar's device chooser",
        )
    })?;
    let settings = project.settings.effective();
    let modules = ide_build::android_modules(&project.root, &project.build_cache_dir(), &settings);
    let module = app_module(modules, path)?;
    let build_dir =
        ide_build::reported_gradle_projects(&project.root, &project.build_cache_dir(), &settings.languages.java.gradle)
            .into_iter()
            .find(|p| p.path == module.path && p.dir == module.dir)
            .and_then(|p| p.build_dir)
            .map_or_else(|| Path::new(&module.dir).join("build"), PathBuf::from);
    let task = module.assemble_task.clone().ok_or_else(|| {
        IdeError::not_found(format!("{path} has no build variant to assemble: reload the Gradle project"))
    })?;
    let build_root = build_root(Path::new(&module.dir), &project.root);
    let flags = |key: &str| ide_run::import::split_args(params.get(key).map_or("", String::as_str));
    Ok(Plan {
        project_root: project.root.clone(),
        serial: serial.to_owned(),
        gradle: gradle_command(project, &build_root, &task),
        build_root,
        build_dir,
        launch: Launch::from_params(params),
        am_flags: flags(android::AM_FLAGS),
        install_flags: match params.get(android::INSTALL_FLAGS) {
            Some(_) => flags(android::INSTALL_FLAGS),
            None => ide_run::import::split_args(android::DEFAULT_INSTALL_FLAGS),
        },
        wait_for_debugger: params.contains_key(WAIT_FOR_DEBUGGER),
        source: config
            .env
            .get(ADB_SOURCE)
            .map(|source| source.trim())
            .filter(|source| !source.is_empty())
            .unwrap_or("local")
            .to_owned(),
        module,
    })
}

type Say = Arc<dyn Fn(OutputChunk) + Send + Sync>;

fn system(say: &Say, text: impl Into<String>) {
    say(OutputChunk::System { text: format!("{}\n", text.into()) });
}

fn line(say: &Say) -> impl FnMut(Stream, String) + '_ {
    move |stream, text| {
        let text = format!("{text}\n");
        say(match stream {
            Stream::Stdout => OutputChunk::Stdout { text },
            Stream::Stderr => OutputChunk::Stderr { text },
        })
    }
}

/// Runs the phases up to the app's start and turns `config` into the process that follows the
/// app; the returned stop force-stops it (none when nothing was launched).
pub(super) async fn prepare(
    host: &Host,
    project: &Arc<Project>,
    config: &mut RunConfig,
    on_output: Say,
    cancel: &CancellationToken,
) -> IdeResult<Option<DirectStop>> {
    let plan = {
        let (project, config) = (project.clone(), config.clone());
        host.blocking(move || plan(&project, &config)).await?
    };
    // The adb client talks to the source of the chosen device: this computer's server, or the
    // SSH tunnel to that source's remote adb server. The follow-up process and Stop inherit the
    // same endpoint variables from `config.env`.
    let endpoint = host.remote_adb.endpoint_for_source(host, project, &plan.source).await?;
    let remote_env = endpoint.env();
    let phases_endpoint = endpoint.clone();
    let remote_adb = host.remote_adb.clone();
    let cancel = cancel.clone();
    let (process, stop) =
        host.blocking(move || run_phases(&plan, &phases_endpoint, &remote_adb, &on_output, &cancel)).await?;
    config.env.remove("ANDROID_ADB_SERVER_ADDRESS");
    config.env.remove("ANDROID_ADB_SERVER_PORT");
    for (key, value) in remote_env {
        config.env.insert(key.to_owned(), value);
    }
    config.command = process.0.to_string_lossy().into_owned();
    config.args = process.1;
    config.extras.display = Some(process.2);
    Ok(stop)
}

type Process = (PathBuf, Vec<String>, String);

fn run_phases(
    plan: &Plan,
    endpoint: &AdbEndpoint,
    remote_adb: &crate::ops::remote_adb::RemoteAdb,
    say: &Say,
    cancel: &CancellationToken,
) -> IdeResult<(Process, Option<DirectStop>)> {
    let serial = plan.serial.as_str();
    let adb = Adb::new(endpoint.clone())?;
    // 1. The device: online, and booted when it is a just-started emulator.
    android::require_online_on(&adb, serial, cancel)?;
    android::wait_for_boot_on(&adb, serial, cancel, android::BOOT_TIMEOUT, &mut || {
        system(say, format!("Waiting for {serial} to finish booting…"))
    })?;

    // 2. The selected variant's APK (queued on the unified ide-build project slot).
    let variant = &plan.module.selected;
    let ok = ide_build::compile::with_build_slot(
        &plan.project_root,
        cancel,
        || system(say, "Waiting for the running Gradle build…"),
        || {
            system(say, format!("Building {} ({variant}): {}", plan.module.path, command_line(&plan.gradle)));
            let mut cmd = std::process::Command::new(&plan.gradle.command);
            cmd.args(&plan.gradle.args).envs(&plan.gradle.env).current_dir(&plan.build_root);
            let (ok, _) = GRADLE.stream(cmd, cancel, &mut line(say))?;
            Ok(ok)
        },
    )?;
    if !ok {
        return Err(IdeError::invalid(format!(
            "The Gradle build of {} failed: see the build output above",
            plan.module.path
        )));
    }

    // 3. The APK for the device's ABIs.
    let abis = android::device_abis_on(&adb, serial, cancel)?;
    let metadata = android::output_metadata(&plan.build_dir, variant)?;
    let apk = android::pick_apk(&metadata, &abis)?;
    let app_id = apk
        .application_id
        .clone()
        .or_else(|| plan.module.application_id.clone())
        .ok_or_else(|| IdeError::not_found(format!("The build of {variant} names no applicationId")))?;

    // 4. Install.
    let flags = plan.install_flags.join(" ");
    let flags = if flags.is_empty() { String::new() } else { format!("{flags} ") };
    system(say, format!("Installing {app_id} on {serial}: adb install {flags}{}", apk.path.display()));
    android::install_on(&adb, serial, &plan.install_flags, &apk.path, &app_id, cancel, &mut line(say))?;

    // 5. Launch.
    let am = android::am_start_args(
        &plan.launch,
        &app_id,
        plan.module.namespace.as_deref(),
        plan.module.launcher_activity.as_deref(),
        &plan.am_flags,
        plan.wait_for_debugger,
    )?;
    let Some(am) = am else {
        system(say, format!("Installed {app_id}; the configuration launches nothing"));
        let args = ["-s", serial, "shell", "pm", "path", &app_id].map(str::to_owned).to_vec();
        return Ok(((adb.program().to_path_buf(), args, format!("adb -s {serial} shell pm path {app_id}")), None));
    };
    // A debug run waits here until its debugger is ready to attach, so `am start -D` does not
    // spend Android's 10 s content provider timeout on a cold debug adapter. Register the gate
    // before printing the line the UI reacts to.
    let gate = plan
        .wait_for_debugger
        .then(|| remote_adb.begin_android_launch(&plan.project_root, &plan.source, serial, &app_id));
    system(say, format!("Launching on {serial}: adb shell am {}", android::shell_line(&am)));
    if let Some(gate) = gate {
        gate.wait(cancel)?;
    }
    let started = android::start_on(&adb, serial, &am, cancel)?;
    for text in started.lines().filter(|l| !l.trim().is_empty()) {
        say(OutputChunk::Stdout { text: format!("{text}\n") });
    }
    let (follow, args) = android::watch_command_on(&adb, serial, &app_id);
    let (stop_program, stop_args) = android::force_stop_command_on(&adb, serial, &app_id);
    let stop = DirectStop {
        program: stop_program,
        display: format!("adb -s {serial} shell am force-stop {app_id}"),
        args: stop_args,
        verify: None,
    };
    Ok(((follow, args, format!("Following {app_id} on {serial}")), Some(stop)))
}

fn command_line(gradle: &RunConfig) -> String {
    let program = Path::new(&gradle.command).file_name().map_or(gradle.command.clone(), |n| {
        let n = n.to_string_lossy();
        if n.starts_with("gradlew") { format!("./{n}") } else { n.into_owned() }
    });
    std::iter::once(program).chain(gradle.args.iter().cloned()).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn module(path: &str, kind: &str, dir: &str) -> AndroidModule {
        AndroidModule {
            path: path.to_owned(),
            dir: dir.to_owned(),
            kind: kind.to_owned(),
            namespace: Some("com.example.notes".into()),
            compile_sdk: None,
            min_sdk: None,
            target_sdk: None,
            variants: Vec::new(),
            selected: "freeDebug".into(),
            application_id: Some("com.example.notes.free.debug".into()),
            assemble_task: Some(format!("{path}:assembleFreeDebug")),
            unit_test_task: None,
            android_test_task: None,
            launcher_activity: Some("com.example.notes.MainActivity".into()),
            source_roots: Vec::new(),
        }
    }

    #[test]
    fn one_configuration_per_app_module_with_default_options() {
        let root = Path::new("/p");
        let c = config(root, &module(":app", "application", "/p/app"));
        assert_eq!((c.id.as_str(), c.name.as_str(), c.kind.as_str()), ("android:app::app", "app", "android"));
        assert_eq!(c.cwd.as_deref().map(Path::new), Some(Path::new("app")));
        assert_eq!(c.extras.params.get("module").map(String::as_str), Some(":app"));
        assert_eq!(c.extras.params.get("launch").map(String::as_str), Some("default"));
        assert_eq!(c.extras.params.get("installFlags").map(String::as_str), Some("-r -t"));
        // A nested module is named by its last segment; the root project by its folder.
        assert_eq!(config(root, &module(":apps:wear", "application", "/p/apps/wear")).name, "wear");
        assert_eq!(config(root, &module(":", "application", "/p/notes")).name, "notes");
    }

    #[test]
    fn an_app_refuses_an_ssh_or_container_target() {
        let mut c = config(Path::new("/p"), &module(":app", "application", "/p/app"));
        assert!(require_local(&c).is_ok());
        c.extras.target = Some(String::new());
        assert!(require_local(&c).is_ok());
        c.extras.target = Some("ssh:devbox".into());
        assert!(require_local(&c).unwrap_err().message.contains("This Computer"));
        c.kind = "gradle".into();
        assert!(require_local(&c).is_ok());
    }

    /// The fixture app's sync (`ide-build` testdata): `:app` with free / paid × debug / release, library `:core`.
    fn synced(variants: &[(&str, &str)]) -> Vec<AndroidModule> {
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-build/testdata/android/agp-8.13.txt");
        let reported = ide_build::gradle::parse_reported_projects(&std::fs::read_to_string(file).unwrap());
        let chosen = variants.iter().map(|(m, v)| ((*m).to_owned(), (*v).to_owned())).collect();
        ide_build::android::modules(&reported, &chosen)
    }

    #[test]
    fn apps_get_a_configuration_and_libraries_none() {
        let configs = app_configs(Path::new("/p"), &synced(&[]));
        assert_eq!(configs.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["android:app::app"]);
        let library_only: Vec<_> = synced(&[]).into_iter().filter(|m| m.kind == "library").collect();
        assert!(app_configs(Path::new("/p"), &library_only).is_empty());
        let err = app_module(synced(&[]), ":core").unwrap_err();
        assert!(err.message.contains("library module, not an app"), "{}", err.message);
        let err = app_module(synced(&[]), ":gone").unwrap_err();
        assert!(err.message.contains("reload the Gradle project"), "{}", err.message);
    }

    #[test]
    fn a_run_builds_the_variant_selected_when_it_starts() {
        let app = app_module(synced(&[]), ":app").unwrap();
        assert_eq!(app.assemble_task.as_deref(), Some(":app:assembleFreeDebug"));
        assert_eq!(app.application_id.as_deref(), Some("com.example.notes.free.debug"));
        // Build Variants switched to paidRelease between two runs: the configuration is the same.
        let app = app_module(synced(&[(":app", "paidRelease")]), ":app").unwrap();
        assert_eq!(
            (app.selected.as_str(), app.assemble_task.as_deref()),
            ("paidRelease", Some(":app:assemblePaidRelease"))
        );
        assert_eq!(app.application_id.as_deref(), Some("com.example.notes"));
    }

    #[test]
    fn the_build_root_is_the_nearest_folder_with_a_settings_file() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::create_dir_all(root.join("android/app")).unwrap();
        std::fs::write(root.join("android/settings.gradle.kts"), "").unwrap();
        assert_eq!(build_root(&root.join("android/app"), root), root.join("android"));
        assert_eq!(build_root(&root.join("other"), root), root);
    }

    #[test]
    fn the_console_names_the_wrapper_as_typed() {
        let mut gradle = config(Path::new("/p"), &module(":app", "application", "/p/app"));
        gradle.command = "/p/gradlew".into();
        gradle.args = vec![":app:assembleFreeDebug".into()];
        assert_eq!(command_line(&gradle), "./gradlew :app:assembleFreeDebug");
        gradle.command = "/opt/homebrew/bin/gradle".into();
        assert_eq!(command_line(&gradle), "gradle :app:assembleFreeDebug");
    }
}
