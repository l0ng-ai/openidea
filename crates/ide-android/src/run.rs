//! What an Android app run does on a device (the run itself is phased by `ide-host`): wait for
//! the device, pick the APK a build wrote for it, install it, start it, and stop it. Every
//! step that talks to the device honours a [`CancellationToken`], so Stop ends it at once.

use crate::Adb;
#[cfg(test)]
use crate::AdbEndpoint;
use crate::process;
use ide_core::cli_process::{CliTool, Decoding, Stream};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

/// Run configuration kind of an Android app module.
pub const KIND: &str = "android";
/// `params` keys of an Android app configuration.
pub const MODULE: &str = "module";
pub const LAUNCH: &str = "launch";
pub const ACTIVITY: &str = "activity";
pub const DEEP_LINK: &str = "deepLink";
pub const AM_FLAGS: &str = "amFlags";
pub const INSTALL_FLAGS: &str = "installFlags";
/// Install flags of a new configuration: replace the installed app, allow test-only APKs.
pub const DEFAULT_INSTALL_FLAGS: &str = "-r -t";

/// A quick question to the device (`getprop`, `get-state`).
const QUERY: Duration = Duration::from_secs(20);
/// How long a booting device gets to report `sys.boot_completed=1`.
pub const BOOT_TIMEOUT: Duration = Duration::from_secs(300);
const BOOT_POLL: Duration = Duration::from_secs(1);
/// `am start -W` waits for the activity to draw; a slow first start can take a while.
const START: Duration = Duration::from_secs(120);
const UNINSTALL: Duration = Duration::from_secs(120);

const ADB: CliTool = CliTool::new("adb", Decoding::ToolOutput);

/// What ▶ starts once the app is installed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Launch {
    /// The manifest's `MAIN` / `LAUNCHER` activity.
    Default,
    /// An activity by class name; a leading `.` is relative to the module's namespace.
    Activity(String),
    /// A URL opened with `ACTION_VIEW` in the app.
    DeepLink(String),
    /// Install only.
    Nothing,
}

impl Launch {
    /// The launch a configuration's `params` choose (`launch`, `activity`, `deepLink`).
    pub fn from_params(params: &std::collections::BTreeMap<String, String>) -> Self {
        let value = |key: &str| params.get(key).map(|v| v.trim().to_owned()).unwrap_or_default();
        match value(LAUNCH).as_str() {
            "activity" => Self::Activity(value(ACTIVITY)),
            "deepLink" => Self::DeepLink(value(DEEP_LINK)),
            "nothing" => Self::Nothing,
            _ => Self::Default,
        }
    }
}

/// The `am` arguments that start the app (`start …`), or `None` for [`Launch::Nothing`].
/// `app_id` is the installed `applicationId` (with its suffixes); `namespace` resolves a
/// relative activity, which `am` would resolve against `app_id` instead. `wait_for_debugger`
/// (`-D`) is the hook of a debug launch; it drops `-W`, as the activity only finishes launching
/// once a debugger attaches, and the debugger attaches after the start returns.
pub fn am_start_args(
    launch: &Launch,
    app_id: &str,
    namespace: Option<&str>,
    launcher_activity: Option<&str>,
    extra_flags: &[String],
    wait_for_debugger: bool,
) -> IdeResult<Option<Vec<String>>> {
    let mut args = vec!["start".to_owned()];
    args.push(if wait_for_debugger { "-D" } else { "-W" }.to_owned());
    args.extend(extra_flags.iter().cloned());
    match launch {
        Launch::Nothing => return Ok(None),
        Launch::Default => {
            let activity = launcher_activity.ok_or_else(|| {
                IdeError::invalid(
                    "The manifest has no launcher activity (an activity with the MAIN action and LAUNCHER category). \
                     In the run configuration, choose a specified activity, a deep link or Nothing.",
                )
            })?;
            args.extend(["-n".to_owned(), format!("{app_id}/{}", qualified(activity, namespace))]);
        }
        Launch::Activity(activity) => {
            if activity.is_empty() {
                return Err(IdeError::invalid("Enter the activity to launch in the run configuration."));
            }
            args.extend(["-n".to_owned(), format!("{app_id}/{}", qualified(activity, namespace))]);
        }
        Launch::DeepLink(url) => {
            if url.is_empty() {
                return Err(IdeError::invalid("Enter the deep link to open in the run configuration."));
            }
            args.extend(
                ["-a", "android.intent.action.VIEW", "-c", "android.intent.category.BROWSABLE", "-d", url, app_id]
                    .map(str::to_owned),
            );
        }
    }
    Ok(Some(args))
}

fn qualified(activity: &str, namespace: Option<&str>) -> String {
    match namespace {
        Some(ns) if activity.starts_with('.') => format!("{ns}{activity}"),
        _ => activity.to_owned(),
    }
}

/// The device's command line for `am` (`adb shell` joins its arguments into one line, so
/// each is quoted for the device's shell).
pub fn shell_line(args: &[String]) -> String {
    let quote = |a: &String| {
        if !a.is_empty() && a.chars().all(|c| c.is_ascii_alphanumeric() || "-_./:=@%+,".contains(c)) {
            a.clone()
        } else {
            format!("'{}'", a.replace('\'', r"'\''"))
        }
    };
    args.iter().map(quote).collect::<Vec<_>>().join(" ")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutputMetadata {
    #[serde(default)]
    variant_name: Option<String>,
    #[serde(default)]
    application_id: Option<String>,
    #[serde(default)]
    elements: Vec<OutputElement>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutputElement {
    #[serde(default, rename = "type")]
    kind: String,
    #[serde(default)]
    filters: Vec<OutputFilter>,
    output_file: String,
}

impl OutputElement {
    /// The value of the element's `kind` filter (`ABI`, `DENSITY`).
    fn filter(&self, kind: &str) -> Option<&str> {
        self.filters.iter().find(|f| f.filter_type.eq_ignore_ascii_case(kind)).map(|f| f.value.as_str())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutputFilter {
    filter_type: String,
    value: String,
}

/// The APK a build wrote for a device, with the `applicationId` it installs as.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuiltApk {
    pub path: PathBuf,
    pub application_id: Option<String>,
}

/// The `output-metadata.json` AGP wrote for `variant` under `<build_dir>/outputs/apk/`
/// (`free/debug/`, `debug/`, …): the one whose `variantName` is `variant`. `build_dir` is the
/// module's `layout.buildDirectory`.
pub fn output_metadata(build_dir: &Path, variant: &str) -> IdeResult<PathBuf> {
    let base = build_dir.join("outputs").join("apk");
    let mut stack = vec![(base.clone(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        let file = dir.join("output-metadata.json");
        if let Ok(text) = std::fs::read_to_string(&file)
            && serde_json::from_str::<OutputMetadata>(&text)
                .is_ok_and(|m| m.variant_name.as_deref().is_some_and(|name| names_variant(name, variant)))
        {
            return Ok(file);
        }
        if depth < 4 {
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                if entry.file_type().is_ok_and(|t| t.is_dir()) {
                    stack.push((entry.path(), depth + 1));
                }
            }
        }
    }
    Err(IdeError::not_found(format!(
        "The build wrote no APK for the {variant} variant: no output-metadata.json for it under {}",
        base.display()
    )))
}

/// Whether `name`, an `output-metadata.json`'s `variantName`, is `variant`. AGP 4.1 wrote the name
/// of the task that processed the resources there (`processFreeDebugResources`).
fn names_variant(name: &str, variant: &str) -> bool {
    if name == variant {
        return true;
    }
    let mut chars = variant.chars();
    let Some(first) = chars.next() else { return false };
    name.strip_prefix("process")
        .and_then(|rest| rest.strip_suffix("Resources"))
        .is_some_and(|task| task.chars().eq(first.to_uppercase().chain(chars)))
}

/// The APK of `metadata` (an `output-metadata.json`) for a device with ABIs `abis`, most
/// preferred first (`ro.product.cpu.abilist`): the split for the first ABI that has one, else
/// the universal APK, else the only one. Density splits are only taken when nothing else fits.
pub fn pick_apk(metadata: &Path, abis: &[String]) -> IdeResult<BuiltApk> {
    let text = std::fs::read_to_string(metadata)?;
    let parsed: OutputMetadata = serde_json::from_str(&text)
        .map_err(|e| IdeError::invalid(format!("{} is not valid: {e}", metadata.display())))?;
    let dir = metadata.parent().unwrap_or(Path::new(""));
    let abi_of = |e: &OutputElement| e.filter("ABI").map(str::to_owned);
    let found = abis
        .iter()
        .find_map(|abi| {
            let matching = || parsed.elements.iter().filter(move |e| e.filter("ABI") == Some(abi.as_str()));
            matching().find(|e| e.filter("DENSITY").is_none()).or_else(|| matching().next())
        })
        .or_else(|| parsed.elements.iter().find(|e| e.kind == "UNIVERSAL"))
        .or_else(|| parsed.elements.iter().find(|e| e.filters.is_empty()))
        // The device's ABIs are unknown: any APK is worth a try.
        .or_else(|| parsed.elements.first().filter(|_| abis.is_empty()));
    let Some(element) = found else {
        let built: Vec<String> = parsed.elements.iter().filter_map(abi_of).collect();
        return Err(IdeError::invalid(if parsed.elements.is_empty() {
            format!("{} lists no APK", metadata.display())
        } else {
            format!(
                "No APK of this build runs on the device: it supports {}, the build has {}. \
                 Add one of its ABIs to splits.abi, or turn on universalApk.",
                abis.join(", "),
                built.join(", ")
            )
        }));
    };
    Ok(BuiltApk { path: dir.join(&element.output_file), application_id: parsed.application_id.clone() })
}

/// An `adb install` that failed: its `INSTALL_…` code and what to do about it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstallFailure {
    pub code: String,
    pub detail: String,
}

impl InstallFailure {
    /// The installed app must go first: its signature or version stands in the way.
    pub fn needs_uninstall(&self) -> bool {
        matches!(
            self.code.as_str(),
            "INSTALL_FAILED_UPDATE_INCOMPATIBLE"
                | "INSTALL_FAILED_VERSION_DOWNGRADE"
                | "INSTALL_FAILED_SHARED_USER_INCOMPATIBLE"
        )
    }

    /// What the console and the notification say. When [`Self::needs_uninstall`], it ends
    /// with `Uninstall <app id> from <serial> …`, which the IDE turns into an offer.
    pub fn message(&self, app_id: &str, serial: &str) -> String {
        let why = match self.code.as_str() {
            "INSTALL_FAILED_UPDATE_INCOMPATIBLE" | "INSTALL_FAILED_SHARED_USER_INCOMPATIBLE" => {
                "The app on the device is signed with a different key than this build"
            }
            "INSTALL_FAILED_VERSION_DOWNGRADE" => {
                "The device has a newer version of the app (add -d to the install flags to downgrade)"
            }
            "INSTALL_FAILED_INSUFFICIENT_STORAGE" => "The device has not enough free storage",
            "INSTALL_FAILED_OLDER_SDK" => "The device's Android version is older than the app's minSdk",
            "INSTALL_FAILED_NO_MATCHING_ABIS" => "The APK has no native code for the device's ABI",
            "INSTALL_FAILED_TEST_ONLY" => "The APK is test-only: add -t to the install flags",
            "INSTALL_FAILED_ALREADY_EXISTS" => "The app is already installed: add -r to the install flags",
            "INSTALL_FAILED_USER_RESTRICTED" | "INSTALL_FAILED_ABORTED" => {
                "The device refused the installation: confirm it on the device, or allow installing over USB in its developer options"
            }
            "INSTALL_PARSE_FAILED_NO_CERTIFICATES" => "The APK is not signed",
            "INSTALL_FAILED_CONFLICTING_PROVIDER" => "Another installed app declares the same content provider",
            "INSTALL_FAILED_DUPLICATE_PERMISSION" => "Another installed app defines the same permission",
            "INSTALL_FAILED_INVALID_APK" => "The APK is invalid",
            _ => "The installation failed",
        };
        let detail = if self.detail.is_empty() { String::new() } else { format!(": {}", self.detail) };
        let mut text = format!("{why} ({}{detail}).", self.code);
        if self.needs_uninstall() {
            text.push_str(&format!(
                "\nUninstall {app_id} from {serial} and run again: this deletes the app's data on the device."
            ));
        }
        text
    }
}

/// The failure in `adb install`'s output (`Failure [INSTALL_FAILED_… : detail]`), if any.
pub fn install_failure(output: &str) -> Option<InstallFailure> {
    let start = output.find("Failure [")? + "Failure [".len();
    let rest = &output[start..];
    let body = &rest[..rest.find(']').unwrap_or(rest.len())];
    let (code, detail) = body.split_once(':').unwrap_or((body, ""));
    Some(InstallFailure { code: code.trim().to_owned(), detail: detail.trim().to_owned() })
}

/// What `am start` printed when it could not start the activity (`Error: …`, `Error type 3`).
pub fn start_error(output: &str) -> Option<String> {
    let errors: Vec<&str> = output
        .lines()
        .map(str::trim)
        .filter(|l| l.starts_with("Error") || l.starts_with("java.lang.SecurityException") || l.contains("Exception:"))
        .collect();
    (!errors.is_empty()).then(|| errors.join("\n"))
}

fn adb_command(adb: &Adb, serial: &str) -> Command {
    adb.serial(serial)
}

fn trimmed(out: &process::Output) -> String {
    let text = if out.stderr.trim().is_empty() { &out.stdout } else { &out.stderr };
    text.trim().trim_start_matches("error: ").to_owned()
}

/// Fails unless `serial` is online: not connected, unauthorized and offline devices each say
/// what to do.
pub fn require_online(serial: &str, cancel: &CancellationToken) -> IdeResult<()> {
    require_online_on(&Adb::local()?, serial, cancel)
}

/// [`require_online`] through `adb`'s endpoint.
pub fn require_online_on(adb: &Adb, serial: &str, cancel: &CancellationToken) -> IdeResult<()> {
    let mut cmd = adb_command(adb, serial);
    cmd.arg("get-state");
    let out = process::run(cmd, QUERY, Some(cancel))?;
    let state = if out.success { out.stdout.trim().to_owned() } else { trimmed(&out) };
    if state == "device" {
        return Ok(());
    }
    Err(IdeError::unavailable(if state.contains("unauthorized") {
        format!(
            "{serial} is unauthorized: unlock it and allow USB debugging in the prompt on its screen, then run again"
        )
    } else if state.contains("offline") {
        format!("{serial} is offline: reconnect it, or restart the emulator, and run again")
    } else if state.contains("not found") || state.is_empty() {
        format!("{serial} is not connected: connect it or choose another device in the toolbar")
    } else {
        format!("{serial} is not ready: {state}")
    }))
}

/// The local-path test helper of [`require_online_on`].
#[cfg(test)]
fn require_online_with(adb: &Path, serial: &str, cancel: &CancellationToken) -> IdeResult<()> {
    require_online_on(&Adb::from_program(adb, AdbEndpoint::local()), serial, cancel)
}

fn getprop(adb: &Adb, serial: &str, name: &str, cancel: &CancellationToken) -> IdeResult<String> {
    let mut cmd = adb_command(adb, serial);
    cmd.args(["shell", "getprop", name]);
    let out = process::run(cmd, QUERY, Some(cancel))?;
    Ok(if out.success { out.stdout.trim().to_owned() } else { String::new() })
}

/// Waits until `serial` reports `sys.boot_completed=1` (a just-started emulator is online to
/// adb long before it can install anything). `on_wait` is told once, when it has to wait.
pub fn wait_for_boot(serial: &str, cancel: &CancellationToken, on_wait: &mut dyn FnMut()) -> IdeResult<()> {
    wait_for_boot_on(&Adb::local()?, serial, cancel, BOOT_TIMEOUT, on_wait)
}

/// [`wait_for_boot`] through `adb`'s endpoint.
pub fn wait_for_boot_on(
    adb: &Adb,
    serial: &str,
    cancel: &CancellationToken,
    timeout: Duration,
    on_wait: &mut dyn FnMut(),
) -> IdeResult<()> {
    let deadline = Instant::now() + timeout;
    let mut told = false;
    loop {
        if getprop(adb, serial, "sys.boot_completed", cancel)? == "1" {
            return Ok(());
        }
        if !told {
            on_wait();
            told = true;
        }
        if Instant::now() >= deadline {
            return Err(IdeError::unavailable(format!("{serial} did not finish booting in {}s", timeout.as_secs())));
        }
        let pause = Instant::now() + BOOT_POLL;
        while Instant::now() < pause {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

#[cfg(test)]
fn wait_for_boot_with(
    adb: &Path,
    serial: &str,
    cancel: &CancellationToken,
    timeout: Duration,
    on_wait: &mut dyn FnMut(),
) -> IdeResult<()> {
    wait_for_boot_on(&Adb::from_program(adb, AdbEndpoint::local()), serial, cancel, timeout, on_wait)
}

/// The device's ABIs, most preferred first.
pub fn device_abis(serial: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
    device_abis_on(&Adb::local()?, serial, cancel)
}

/// [`device_abis`] through `adb`'s endpoint.
pub fn device_abis_on(adb: &Adb, serial: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
    let mut list = getprop(adb, serial, "ro.product.cpu.abilist", cancel)?;
    if list.is_empty() {
        list = getprop(adb, serial, "ro.product.cpu.abi", cancel)?;
    }
    Ok(list.split(',').map(str::trim).filter(|a| !a.is_empty()).map(str::to_owned).collect())
}

#[cfg(test)]
fn device_abis_with(adb: &Path, serial: &str, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
    device_abis_on(&Adb::from_program(adb, AdbEndpoint::local()), serial, cancel)
}

/// `adb install <flags> <apk>` on `serial`, its output lines handed to `on_line`. A failure
/// carries [`InstallFailure::message`] (`app_id` names the app in it).
pub fn install(
    serial: &str,
    flags: &[String],
    apk: &Path,
    app_id: &str,
    cancel: &CancellationToken,
    on_line: &mut dyn FnMut(Stream, String),
) -> IdeResult<()> {
    install_on(&Adb::local()?, serial, flags, apk, app_id, cancel, on_line)
}

/// [`install`] through `adb`'s endpoint.
pub fn install_on(
    adb: &Adb,
    serial: &str,
    flags: &[String],
    apk: &Path,
    app_id: &str,
    cancel: &CancellationToken,
    on_line: &mut dyn FnMut(Stream, String),
) -> IdeResult<()> {
    let mut cmd = adb_command(adb, serial);
    cmd.arg("install").args(flags).arg(apk);
    let mut output = String::new();
    let (ok, _) = ADB.stream(cmd, cancel, &mut |stream, line| {
        output.push_str(&line);
        output.push('\n');
        on_line(stream, line);
    })?;
    match install_failure(&output) {
        Some(failure) => Err(IdeError::invalid(failure.message(app_id, serial))),
        None if ok => Ok(()),
        None => Err(IdeError::invalid(format!(
            "adb install failed: {}",
            output.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("no output").trim()
        ))),
    }
}

#[cfg(test)]
fn install_with(
    adb: &Path,
    serial: &str,
    flags: &[String],
    apk: &Path,
    app_id: &str,
    cancel: &CancellationToken,
    on_line: &mut dyn FnMut(Stream, String),
) -> IdeResult<()> {
    install_on(&Adb::from_program(adb, AdbEndpoint::local()), serial, flags, apk, app_id, cancel, on_line)
}

/// `adb shell am <args>`: what it printed, or why it could not start the app.
pub fn start(serial: &str, am_args: &[String], cancel: &CancellationToken) -> IdeResult<String> {
    start_on(&Adb::local()?, serial, am_args, cancel)
}

/// [`start`] through `adb`'s endpoint.
pub fn start_on(adb: &Adb, serial: &str, am_args: &[String], cancel: &CancellationToken) -> IdeResult<String> {
    let mut cmd = adb_command(adb, serial);
    cmd.args(["shell", &format!("am {}", shell_line(am_args))]);
    let out = process::run(cmd, START, Some(cancel))?;
    let text = format!("{}{}", out.stdout, out.stderr);
    match start_error(&text) {
        Some(error) => Err(IdeError::invalid(format!("Could not start the app: {error}"))),
        None if out.success => Ok(out.stdout),
        None => Err(IdeError::invalid(format!("Could not start the app: {}", trimmed(&out)))),
    }
}

#[cfg(test)]
fn start_with(adb: &Path, serial: &str, am_args: &[String], cancel: &CancellationToken) -> IdeResult<String> {
    start_on(&Adb::from_program(adb, AdbEndpoint::local()), serial, am_args, cancel)
}

/// `adb uninstall <app id>` on `serial`.
pub fn uninstall(serial: &str, app_id: &str) -> IdeResult<()> {
    uninstall_on(&Adb::local()?, serial, app_id)
}

/// [`uninstall`] through `adb`'s endpoint.
pub fn uninstall_on(adb: &Adb, serial: &str, app_id: &str) -> IdeResult<()> {
    let mut cmd = adb_command(adb, serial);
    cmd.args(["uninstall", app_id]);
    let out = process::run(cmd, UNINSTALL, None)?;
    if out.success && !out.stdout.contains("Failure") {
        Ok(())
    } else {
        Err(IdeError::invalid(format!("Could not uninstall {app_id}: {}", trimmed(&out))))
    }
}

#[cfg(test)]
fn uninstall_with(adb: &Path, serial: &str, app_id: &str) -> IdeResult<()> {
    uninstall_on(&Adb::from_program(adb, AdbEndpoint::local()), serial, app_id)
}

/// The adb program and arguments of Stop: `adb -s <serial> shell am force-stop <app id>`.
pub fn force_stop_command(serial: &str, app_id: &str) -> IdeResult<(PathBuf, Vec<String>)> {
    Ok(force_stop_command_on(&Adb::local()?, serial, app_id))
}

/// [`force_stop_command`] through `adb`'s endpoint.
pub fn force_stop_command_on(adb: &Adb, serial: &str, app_id: &str) -> (PathBuf, Vec<String>) {
    let args = ["-s", serial, "shell", "am", "force-stop", app_id].map(str::to_owned).to_vec();
    (adb.program().to_path_buf(), args)
}

/// How many times, 0.2 s apart, the follower looks for the app's process before giving up:
/// `am start -D` returns before the process exists (there is no `-W` to wait for it).
const WATCH_POLLS: u32 = 75;

/// The adb program and arguments of the process an app run keeps while the app runs: it
/// waits for the app's process to appear, prints its pid and exits once the process is gone
/// (crashed, closed, or force-stopped by Stop). Without `pidof` (before Android 7) it says the
/// app is not running after the wait.
pub fn watch_command(serial: &str, app_id: &str) -> IdeResult<(PathBuf, Vec<String>)> {
    Ok(watch_command_on(&Adb::local()?, serial, app_id))
}

/// [`watch_command`] through `adb`'s endpoint.
pub fn watch_command_on(adb: &Adb, serial: &str, app_id: &str) -> (PathBuf, Vec<String>) {
    (adb.program().to_path_buf(), watch_args(serial, app_id, WATCH_POLLS))
}

fn watch_args(serial: &str, app_id: &str, polls: u32) -> Vec<String> {
    let app = shell_line(&[app_id.to_owned()]);
    let script = format!(
        "pid=$(pidof {app}); tries=0; \
         while [ -z \"$pid\" ] && [ $tries -lt {polls} ]; do sleep 0.2; pid=$(pidof {app}); tries=$((tries + 1)); done; \
         if [ -z \"$pid\" ]; then echo {app} is not running; exit 0; fi; \
         echo \"Connected to process $pid (\"{app}\")\"; \
         while pidof {app} >/dev/null 2>&1; do sleep 1; done; echo {app} has ended"
    );
    vec!["-s".to_owned(), serial.to_owned(), "shell".to_owned(), script]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn strings(s: &[&str]) -> Vec<String> {
        s.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn launch_follows_the_params() {
        let params = |pairs: &[(&str, &str)]| -> BTreeMap<String, String> {
            pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
        };
        assert_eq!(Launch::from_params(&params(&[])), Launch::Default);
        assert_eq!(
            Launch::from_params(&params(&[("launch", "activity"), ("activity", " .Settings ")])),
            Launch::Activity(".Settings".into())
        );
        assert_eq!(
            Launch::from_params(&params(&[("launch", "deepLink"), ("deepLink", "notes://open")])),
            Launch::DeepLink("notes://open".into())
        );
        assert_eq!(Launch::from_params(&params(&[("launch", "nothing")])), Launch::Nothing);
    }

    #[test]
    fn the_default_activity_starts_under_the_suffixed_application_id() {
        let args = am_start_args(
            &Launch::Default,
            "com.example.notes.free.debug",
            Some("com.example.notes"),
            Some("com.example.notes.MainActivity"),
            &strings(&["--activity-clear-top"]),
            false,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            args,
            strings(&[
                "start",
                "-W",
                "--activity-clear-top",
                "-n",
                "com.example.notes.free.debug/com.example.notes.MainActivity"
            ])
        );
    }

    #[test]
    fn a_relative_activity_resolves_against_the_namespace() {
        let args =
            am_start_args(&Launch::Activity(".SettingsActivity".into()), "a.b.debug", Some("a.b"), None, &[], true)
                .unwrap()
                .unwrap();
        assert_eq!(args, strings(&["start", "-D", "-n", "a.b.debug/a.b.SettingsActivity"]));
    }

    #[test]
    fn a_debug_launch_waits_for_the_debugger_not_for_the_launch() {
        let launch = |debug| {
            am_start_args(&Launch::Default, "a.b", None, Some("a.b.Main"), &strings(&["-S"]), debug).unwrap().unwrap()
        };
        // `-W` would wait for a launch that the suspended app only finishes once the debugger attaches.
        assert_eq!(launch(true), strings(&["start", "-D", "-S", "-n", "a.b/a.b.Main"]));
        assert_eq!(launch(false), strings(&["start", "-W", "-S", "-n", "a.b/a.b.Main"]));
        let link = am_start_args(&Launch::DeepLink("x://y".into()), "a.b", None, None, &[], true).unwrap().unwrap();
        assert!(link.contains(&"-D".to_owned()) && !link.contains(&"-W".to_owned()), "{link:?}");
    }

    #[test]
    fn a_deep_link_opens_in_the_app_and_nothing_starts_nothing() {
        let args = am_start_args(&Launch::DeepLink("notes://n/1?x=a b".into()), "a.b", None, None, &[], false).unwrap();
        assert_eq!(
            args.unwrap(),
            strings(&[
                "start",
                "-W",
                "-a",
                "android.intent.action.VIEW",
                "-c",
                "android.intent.category.BROWSABLE",
                "-d",
                "notes://n/1?x=a b",
                "a.b"
            ])
        );
        assert_eq!(am_start_args(&Launch::Nothing, "a.b", None, None, &[], false).unwrap(), None);
    }

    #[test]
    fn default_without_a_launcher_activity_says_what_to_choose() {
        let err = am_start_args(&Launch::Default, "a.b", None, None, &[], false).unwrap_err();
        assert!(err.message.contains("no launcher activity"), "{}", err.message);
        assert!(am_start_args(&Launch::Activity(String::new()), "a.b", None, None, &[], false).is_err());
        assert!(am_start_args(&Launch::DeepLink(String::new()), "a.b", None, None, &[], false).is_err());
    }

    #[test]
    fn device_shell_lines_quote_what_the_shell_would_split() {
        assert_eq!(
            shell_line(&strings(&["start", "-d", "notes://n/1?x=a b", "it's"])),
            r"start -d 'notes://n/1?x=a b' 'it'\''s'"
        );
    }

    fn fixture(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata/apk").join(name)
    }

    #[test]
    fn finds_the_variants_metadata_by_its_variant_name() {
        let module = fixture("module").join("build");
        let file = output_metadata(&module, "freeDebug").unwrap();
        assert!(file.ends_with("free/debug/output-metadata.json"), "{}", file.display());
        let apk = pick_apk(&file, &strings(&["arm64-v8a"])).unwrap();
        assert_eq!(apk.path, file.parent().unwrap().join("app-free-debug.apk"));
        assert_eq!(apk.application_id.as_deref(), Some("com.example.notes.free.debug"));
        let paid = output_metadata(&module, "paidRelease").unwrap();
        assert!(paid.ends_with("paid/release/output-metadata.json"));
        let err = output_metadata(&module, "paidDebug").unwrap_err();
        assert!(err.message.contains("paidDebug"), "{}", err.message);
        assert!(output_metadata(&fixture("missing"), "debug").is_err());
    }

    #[test]
    fn agp_4_1_metadata_names_the_resources_task_instead_of_the_variant() {
        let build = tempfile::tempdir().unwrap();
        let write = |dir: &str, name: &str| {
            let dir = build.path().join("outputs/apk").join(dir);
            std::fs::create_dir_all(&dir).unwrap();
            let json = format!(r#"{{"version":2,"variantName":"{name}","elements":[]}}"#);
            std::fs::write(dir.join("output-metadata.json"), json).unwrap();
        };
        write("mtk6735/debug", "processMtk6735DebugResources");
        write("release", "processReleaseResources");
        let found = output_metadata(build.path(), "mtk6735Debug").unwrap();
        assert!(found.ends_with("mtk6735/debug/output-metadata.json"), "{}", found.display());
        assert!(output_metadata(build.path(), "release").unwrap().ends_with("release/output-metadata.json"));
        assert!(output_metadata(build.path(), "mtk6735Release").is_err());
        assert!(!names_variant("processMtk6735DebugResources", "mtk6735"));
        assert!(!names_variant("processResources", ""));
    }

    #[test]
    fn abi_splits_pick_the_devices_preferred_abi_then_the_universal_apk() {
        let file = fixture("splits/output-metadata.json");
        let pick = |abis: &[&str]| pick_apk(&file, &strings(abis)).unwrap().path.file_name().unwrap().to_owned();
        assert_eq!(pick(&["arm64-v8a", "armeabi-v7a", "armeabi"]), "app-arm64-v8a-debug.apk");
        assert_eq!(pick(&["x86", "armeabi-v7a"]), "app-armeabi-v7a-debug.apk");
        // An ABI the build has no split for: the universal APK.
        assert_eq!(pick(&["riscv64"]), "app-universal-debug.apk");
        assert_eq!(pick(&[]), "app-universal-debug.apk");
    }

    #[test]
    fn without_a_universal_apk_an_unsupported_abi_is_an_error() {
        let file = fixture("splits-only/output-metadata.json");
        let err = pick_apk(&file, &strings(&["x86_64", "x86"])).unwrap_err();
        assert!(err.message.contains("x86_64, x86"), "{}", err.message);
        assert!(err.message.contains("arm64-v8a, armeabi-v7a"), "{}", err.message);
        assert_eq!(
            pick_apk(&file, &strings(&["armeabi-v7a"])).unwrap().path.file_name().unwrap(),
            "app-armeabi-v7a-debug.apk"
        );
    }

    #[test]
    fn install_failures_name_the_code_and_the_remedy() {
        let out = "Performing Streamed Install\nadb: failed to install app.apk: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package com.example.notes signatures do not match newer version; ignoring!]\n";
        let failure = install_failure(out).unwrap();
        assert_eq!(failure.code, "INSTALL_FAILED_UPDATE_INCOMPATIBLE");
        assert!(failure.needs_uninstall());
        let message = failure.message("com.example.notes", "R5GL72BXTLY");
        assert!(message.starts_with("The app on the device is signed with a different key"), "{message}");
        assert!(message.contains("\nUninstall com.example.notes from R5GL72BXTLY and run again"), "{message}");

        let old = install_failure("Failure [INSTALL_FAILED_OLDER_SDK]").unwrap();
        assert_eq!((old.code.as_str(), old.detail.as_str()), ("INSTALL_FAILED_OLDER_SDK", ""));
        assert!(!old.needs_uninstall());
        assert!(!old.message("a", "s").contains("Uninstall"));
        assert!(install_failure("Performing Streamed Install\nSuccess\n").is_none());
    }

    #[test]
    fn am_start_errors_are_found() {
        let missing =
            "Starting: Intent { cmp=a.b/.X }\nError type 3\nError: Activity class {a.b/a.b.X} does not exist.\n";
        assert_eq!(start_error(missing).unwrap(), "Error type 3\nError: Activity class {a.b/a.b.X} does not exist.");
        assert!(start_error("Starting: Intent { cmp=a.b/.Main }\nStatus: ok\nLaunchState: COLD\n").is_none());
    }

    #[cfg(unix)]
    mod with_fake_adb {
        use super::super::*;
        use super::strings;
        use std::os::unix::fs::PermissionsExt;

        /// A scripted adb: `script` sees the arguments as `$@` and the call count in `$n`.
        fn fake_adb(dir: &Path, script: &str) -> PathBuf {
            let path = dir.join("adb");
            let counter = dir.join("calls");
            std::fs::write(
                &path,
                format!(
                    "#!/bin/sh\nn=$(( $(cat '{0}' 2>/dev/null || echo 0) + 1 )); echo $n > '{0}'\n{script}\n",
                    counter.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        #[test]
        fn an_unauthorized_or_missing_device_says_what_to_do() {
            let temp = tempfile::tempdir().unwrap();
            let cancel = CancellationToken::new();
            let adb = fake_adb(temp.path(), "echo 'error: device unauthorized.' >&2; exit 1");
            let err = require_online_with(&adb, "R5", &cancel).unwrap_err();
            assert!(err.message.contains("allow USB debugging"), "{}", err.message);
            let adb = fake_adb(temp.path(), "echo \"error: device 'R5' not found\" >&2; exit 1");
            let err = require_online_with(&adb, "R5", &cancel).unwrap_err();
            assert!(err.message.contains("not connected"), "{}", err.message);
            let adb = fake_adb(temp.path(), "echo device");
            require_online_with(&adb, "R5", &cancel).unwrap();
        }

        #[test]
        fn a_fresh_emulator_is_waited_for_until_it_has_booted() {
            let temp = tempfile::tempdir().unwrap();
            let cancel = CancellationToken::new();
            // Booted on the third getprop.
            let adb = fake_adb(temp.path(), "[ $n -ge 3 ] && echo 1 || echo 0");
            let mut waits = 0;
            wait_for_boot_with(&adb, "emulator-5554", &cancel, Duration::from_secs(30), &mut || waits += 1).unwrap();
            assert_eq!(waits, 1);
            let adb = fake_adb(temp.path(), "echo 0");
            let err =
                wait_for_boot_with(&adb, "emulator-5554", &cancel, Duration::from_millis(10), &mut || {}).unwrap_err();
            assert!(err.message.contains("did not finish booting"), "{}", err.message);
        }

        #[test]
        fn stop_while_waiting_for_the_boot_cancels_it() {
            let temp = tempfile::tempdir().unwrap();
            let cancel = CancellationToken::new();
            let adb = fake_adb(temp.path(), "echo 0");
            let stopper = cancel.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                stopper.cancel();
            });
            let started = Instant::now();
            let err =
                wait_for_boot_with(&adb, "emulator-5554", &cancel, Duration::from_secs(60), &mut || {}).unwrap_err();
            assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
            assert!(started.elapsed() < Duration::from_secs(5));
        }

        #[test]
        fn the_abi_list_falls_back_to_the_single_abi() {
            let temp = tempfile::tempdir().unwrap();
            let cancel = CancellationToken::new();
            let adb = fake_adb(temp.path(), "case \"$*\" in *abilist*) echo 'arm64-v8a,armeabi-v7a' ;; esac");
            assert_eq!(device_abis_with(&adb, "R5", &cancel).unwrap(), ["arm64-v8a", "armeabi-v7a"]);
            let adb = fake_adb(temp.path(), "case \"$*\" in *abilist*) echo ;; *) echo x86_64 ;; esac");
            assert_eq!(device_abis_with(&adb, "R5", &cancel).unwrap(), ["x86_64"]);
        }

        #[test]
        fn install_passes_the_flags_and_reports_the_failure() {
            let temp = tempfile::tempdir().unwrap();
            let cancel = CancellationToken::new();
            let args = temp.path().join("args");
            let adb = fake_adb(
                temp.path(),
                &format!(
                    "echo \"$@\" > '{}'; echo 'Performing Streamed Install'; echo 'adb: failed to install x.apk: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package a.b signatures do not match newer version; ignoring!]' >&2; exit 1",
                    args.display()
                ),
            );
            let mut lines = Vec::new();
            let err = install_with(
                &adb,
                "R5",
                &strings(&["-r", "-t", "-d"]),
                Path::new("/out/x.apk"),
                "a.b",
                &cancel,
                &mut |_, l| lines.push(l),
            )
            .unwrap_err();
            assert_eq!(std::fs::read_to_string(&args).unwrap().trim(), "-s R5 install -r -t -d /out/x.apk");
            // stdout and stderr are read concurrently, so their lines may arrive in either order.
            assert!(lines.iter().any(|l| l == "Performing Streamed Install"), "{lines:?}");
            assert!(err.message.contains("Uninstall a.b from R5"), "{}", err.message);
            let adb = fake_adb(temp.path(), "echo 'Performing Streamed Install'; echo Success");
            install_with(&adb, "R5", &[], Path::new("x.apk"), "a.b", &cancel, &mut |_, _| {}).unwrap();
        }

        #[test]
        fn stop_during_the_install_kills_adb() {
            let temp = tempfile::tempdir().unwrap();
            let cancel = CancellationToken::new();
            let adb = fake_adb(temp.path(), "echo 'Performing Streamed Install'; sleep 30; echo Success");
            let stopper = cancel.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                stopper.cancel();
            });
            let started = Instant::now();
            let err = install_with(&adb, "R5", &[], Path::new("x.apk"), "a.b", &cancel, &mut |_, _| {}).unwrap_err();
            assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
            assert!(started.elapsed() < Duration::from_secs(10));
        }

        #[test]
        fn start_runs_am_on_the_device_and_reports_its_error() {
            let temp = tempfile::tempdir().unwrap();
            let cancel = CancellationToken::new();
            let args = temp.path().join("args");
            let adb =
                fake_adb(temp.path(), &format!("printf '%s\\n' \"$@\" > '{}'; echo 'Status: ok'", args.display()));
            start_with(&adb, "R5", &strings(&["start", "-W", "-n", "a.b/a.b.Main"]), &cancel).unwrap();
            assert_eq!(std::fs::read_to_string(&args).unwrap(), "-s\nR5\nshell\nam start -W -n a.b/a.b.Main\n");
            let adb = fake_adb(temp.path(), "echo 'Error: Activity class {a.b/a.b.X} does not exist.'");
            let err = start_with(&adb, "R5", &strings(&["start"]), &cancel).unwrap_err();
            assert!(err.message.contains("does not exist"), "{}", err.message);
        }

        /// A fake adb whose `shell` runs the device script here, with a `pidof` that answers
        /// `pids` (one line per call, empty for no process; the last line repeats).
        fn device_shell(dir: &Path, pids: &[&str]) -> PathBuf {
            let bin = dir.join("bin");
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::write(dir.join("pids"), pids.join("\n") + "\n").unwrap();
            let pidof = bin.join("pidof");
            std::fs::write(
                &pidof,
                format!(
                    "#!/bin/sh\nn=$(( $(cat '{0}/n' 2>/dev/null || echo 0) + 1 )); echo $n > '{0}/n'\n\
                     total=$(wc -l < '{0}/pids'); [ $n -gt $total ] && n=$total\n\
                     pid=$(sed -n \"${{n}}p\" '{0}/pids'); [ -n \"$pid\" ] && echo $pid\n",
                    dir.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&pidof, std::fs::Permissions::from_mode(0o755)).unwrap();
            fake_adb(dir, &format!("[ \"$3\" = shell ] || exit 1; PATH='{}':$PATH exec sh -c \"$4\"", bin.display()))
        }

        fn follow(adb: &Path, polls: u32) -> (bool, Vec<String>) {
            let cancel = CancellationToken::new();
            let mut cmd = Command::new(adb);
            cmd.args(watch_args("R5", "a.b", polls));
            let mut lines = Vec::new();
            let (ok, _) = ADB.stream(cmd, &cancel, &mut |_, l| lines.push(l)).unwrap();
            (ok, lines)
        }

        #[test]
        fn the_follower_waits_for_a_process_that_am_start_d_has_not_created_yet() {
            let temp = tempfile::tempdir().unwrap();
            // Not there for the first lookups (am start -D returned at once), then running, then gone.
            let adb = device_shell(temp.path(), &["", "", "", "4242", "4242", ""]);
            let (ok, lines) = follow(&adb, 10);
            assert!(ok);
            assert_eq!(lines, ["Connected to process 4242 (a.b)", "a.b has ended"]);
        }

        #[test]
        fn the_follower_gives_up_on_an_app_that_never_starts() {
            let temp = tempfile::tempdir().unwrap();
            let adb = device_shell(temp.path(), &[""]);
            let started = Instant::now();
            let (ok, lines) = follow(&adb, 3);
            assert!(ok);
            assert_eq!(lines, ["a.b is not running"]);
            // Three 0.2 s polls; the bound only catches a follower that keeps waiting,
            // with room for a loaded test machine.
            assert!(started.elapsed() < Duration::from_secs(20));
        }

        #[test]
        fn uninstall_reports_a_failure() {
            let temp = tempfile::tempdir().unwrap();
            let adb = fake_adb(temp.path(), "echo Success");
            uninstall_with(&adb, "R5", "a.b").unwrap();
            let adb = fake_adb(temp.path(), "echo 'Failure [DELETE_FAILED_INTERNAL_ERROR]'");
            assert!(uninstall_with(&adb, "R5", "a.b").unwrap_err().message.contains("DELETE_FAILED_INTERNAL_ERROR"));
        }
    }
}
