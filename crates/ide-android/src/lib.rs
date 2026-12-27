//! Android devices and their logs, driven through the `adb` CLI (like git is
//! driven through its CLI).
//!
//! The Logcat tool window needs two things from a device: that it is there, and
//! what it prints. Both come from `adb`, which the Android SDK installs — the
//! IDE does not bundle it.
//!
//! Every function blocks; callers run them off the UI / command threads.

mod avd;
mod debug;
mod ios;
mod model;
mod process;
mod processes;
pub mod run;

pub use avd::{Avd, avd_home, parse_avd_names, read_avd};
pub use debug::AndroidDebugTarget;
pub use ios::{BootedSimulator, booted_simulators, parse_ndjson, parse_simulators, simulator_log};
pub use model::*;

use ide_core::process::{own_group, prepare};
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// `adb devices` is quick unless it starts the daemon, which can take a moment.
const DEVICES: Duration = Duration::from_secs(20);
/// `adb logcat -c` only truncates the buffers.
const CLEAR: Duration = Duration::from_secs(15);
/// `adb shell ps` lists a few hundred processes.
const PS: Duration = Duration::from_secs(10);
/// How much of the buffer to show before following, so opening the window is not empty.
const TAIL_LINES: u32 = 200;
/// Logcat can print thousands of lines a second: batches keep the IPC channel sane,
/// while `IDLE` makes sure a quiet stream still shows its last line promptly.
const BATCH_IDLE: Duration = Duration::from_millis(60);
const BATCH_MAX: usize = 300;
/// How long a started emulator gets to fail: a locked or broken AVD exits within it.
const EMULATOR_STARTUP: Duration = Duration::from_secs(3);

fn exe(name: &str) -> String {
    if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() }
}

/// The adb server endpoint a local `adb` client talks to. `local()` leaves adb's inherited
/// environment alone; [`AdbEndpoint::tcp`] points it at a local tunnel to a remote adb server.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AdbEndpoint {
    pub address: Option<String>,
    pub port: Option<u16>,
}

impl AdbEndpoint {
    /// The machine's own adb server (default or inherited `ANDROID_ADB_SERVER_*`).
    pub fn local() -> Self {
        Self::default()
    }

    /// A server at `address:port` as this machine sees it (normally `127.0.0.1:<tunnel port>`).
    pub fn tcp(address: impl Into<String>, port: u16) -> Self {
        Self { address: Some(address.into()), port: Some(port) }
    }

    pub fn is_local(&self) -> bool {
        self.address.is_none() && self.port.is_none()
    }

    fn apply(&self, cmd: &mut Command) {
        if let Some(address) = &self.address {
            cmd.env("ANDROID_ADB_SERVER_ADDRESS", address);
        }
        if let Some(port) = self.port {
            cmd.env("ANDROID_ADB_SERVER_PORT", port.to_string());
        }
    }

    /// Environment overrides for another child (a run process or its stop command).
    pub fn env(&self) -> Vec<(&'static str, String)> {
        let mut out = Vec::new();
        if let Some(address) = &self.address {
            out.push(("ANDROID_ADB_SERVER_ADDRESS", address.clone()));
        }
        if let Some(port) = self.port {
            out.push(("ANDROID_ADB_SERVER_PORT", port.to_string()));
        }
        out
    }
}

/// An `adb` executable and the server endpoint its commands use.
#[derive(Clone, Debug)]
pub struct Adb {
    program: PathBuf,
    endpoint: AdbEndpoint,
}

impl Adb {
    pub fn local() -> IdeResult<Self> {
        Self::new(AdbEndpoint::local())
    }

    pub fn new(endpoint: AdbEndpoint) -> IdeResult<Self> {
        Self::with_sdk(None, endpoint)
    }

    pub fn with_sdk(sdk: Option<&Path>, endpoint: AdbEndpoint) -> IdeResult<Self> {
        Ok(Self { program: adb_in(sdk)?, endpoint })
    }

    pub fn from_program(program: impl Into<PathBuf>, endpoint: AdbEndpoint) -> Self {
        Self { program: program.into(), endpoint }
    }

    pub fn program(&self) -> &Path {
        &self.program
    }

    pub fn endpoint(&self) -> &AdbEndpoint {
        &self.endpoint
    }

    pub fn command(&self) -> Command {
        let mut cmd = Command::new(&self.program);
        self.endpoint.apply(&mut cmd);
        cmd
    }

    pub fn serial(&self, serial: &str) -> Command {
        let mut cmd = self.command();
        cmd.args(["-s", serial]);
        cmd
    }
}

/// Android SDK locations, most specific first: the environment, then the usual
/// per-platform installs (a GUI app on macOS does not see a shell's `ANDROID_HOME`).
fn sdk_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = ["ANDROID_HOME", "ANDROID_SDK_ROOT"]
        .iter()
        .filter_map(|key| std::env::var_os(key).map(PathBuf::from))
        .collect();
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    if let Some(home) = home.filter(|_| !cfg!(windows)) {
        roots.push(home.join("Library/Android/sdk"));
        roots.push(home.join("Android/Sdk"));
    }
    if cfg!(windows)
        && let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    {
        roots.push(local.join("Android/Sdk"));
    }
    roots
}

/// Where a project's Android SDK was found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SdkSource {
    /// Settings › Languages & Frameworks › Android.
    Setting,
    /// `sdk.dir` of the project's `local.properties`, which Gradle reads too.
    LocalProperties,
    /// This environment variable: `ANDROID_HOME` or `ANDROID_SDK_ROOT`.
    Environment(&'static str),
    /// The folder Android Studio installs to.
    Default,
}

/// The project's Android SDK: `setting` (relative to `project`), then `properties_sdk` (the
/// `sdk.dir` of a `local.properties` the caller read, relative to `project`), then the
/// environment, then the default folder. Only an existing folder counts, except an explicit
/// setting or `sdk.dir`, which are kept so a missing SDK can be reported where it was configured.
pub fn resolve_sdk(
    setting: &str,
    project: &Path,
    properties_sdk: Option<PathBuf>,
    env: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> Option<(PathBuf, SdkSource)> {
    let setting = setting.trim();
    if !setting.is_empty() {
        return Some((project.join(expand_home(setting, &env)), SdkSource::Setting));
    }
    if let Some(dir) = properties_sdk {
        return Some((project.join(dir), SdkSource::LocalProperties));
    }
    let from_env = ["ANDROID_HOME", "ANDROID_SDK_ROOT"]
        .into_iter()
        .filter_map(|k| env(k).filter(|v| !v.is_empty()).map(|v| (PathBuf::from(v), k)))
        .find(|(p, _)| p.is_dir());
    if let Some((dir, var)) = from_env {
        return Some((dir, SdkSource::Environment(var)));
    }
    default_sdk_dirs(&env).into_iter().find(|p| p.is_dir()).map(|p| (p, SdkSource::Default))
}

fn expand_home(path: &str, env: &impl Fn(&str) -> Option<std::ffi::OsString>) -> PathBuf {
    let rest = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\").filter(|_| cfg!(windows)));
    match (rest, env(if cfg!(windows) { "USERPROFILE" } else { "HOME" })) {
        (Some(rest), Some(home)) => PathBuf::from(home).join(rest),
        _ => PathBuf::from(path),
    }
}

fn default_sdk_dirs(env: &impl Fn(&str) -> Option<std::ffi::OsString>) -> Vec<PathBuf> {
    if cfg!(windows) {
        return env("LOCALAPPDATA").map(|l| PathBuf::from(l).join("Android/Sdk")).into_iter().collect();
    }
    let Some(home) = env("HOME").map(PathBuf::from) else { return Vec::new() };
    if cfg!(target_os = "macos") { vec![home.join("Library/Android/sdk")] } else { vec![home.join("Android/Sdk")] }
}

/// `sdk.dir` of a `local.properties` text, read as `java.util.Properties` does (so as Gradle does):
/// unescaped (`C\:\\Android\\sdk` → `C:\Android\sdk`), the last assignment, an empty one too.
pub fn sdk_dir(properties: &str) -> Option<String> {
    let lines = logical_lines(properties);
    let mut assigned = lines.iter().rev().map(|line| property(line));
    assigned.find(|(key, _)| key == "sdk.dir").map(|(_, value)| value).filter(|dir| !dir.is_empty())
}

const PROPERTY_SPACE: [char; 3] = [' ', '\t', '\u{c}'];

/// The lines of a properties text without their indentation, each joined with the ones it
/// continues on (it ends in an unescaped `\`); a comment continues nowhere.
fn logical_lines(properties: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut continued = false;
    for line in properties.replace("\r\n", "\n").split(['\n', '\r']).map(|l| l.trim_start_matches(PROPERTY_SPACE)) {
        let comment = !continued && line.starts_with(['#', '!']);
        let continues = !comment && line.bytes().rev().take_while(|b| *b == b'\\').count() % 2 == 1;
        let text = if continues { &line[..line.len() - 1] } else { line };
        match out.last_mut().filter(|_| continued) {
            Some(last) => last.push_str(text),
            None => out.push(text.to_owned()),
        }
        continued = continues;
    }
    out
}

/// The key and the value of a logical line: the key ends at the first unescaped `=`, `:` or space.
fn property(line: &str) -> (String, String) {
    let mut escaped = false;
    let end = line.find(|c: char| {
        let ends = !escaped && (matches!(c, '=' | ':') || PROPERTY_SPACE.contains(&c));
        escaped = c == '\\' && !escaped;
        ends
    });
    let (key, rest) = line.split_at(end.unwrap_or(line.len()));
    let rest = rest.trim_start_matches(PROPERTY_SPACE);
    let value = rest.strip_prefix(['=', ':']).unwrap_or(rest).trim_start_matches(PROPERTY_SPACE);
    (unescape(key), unescape(value))
}

fn unescape(text: &str) -> String {
    // UTF-16 units, as `\uXXXX` escapes name them (`Jos\u00e9`, a surrogate pair).
    let mut out: Vec<u16> = Vec::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        let c = match c {
            '\\' => match chars.next() {
                Some('u') => {
                    let hex = chars.as_str().get(..4).filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit()));
                    if let Some(unit) = hex.and_then(|h| u16::from_str_radix(h, 16).ok()) {
                        out.push(unit);
                        chars = chars.as_str()[4..].chars();
                        continue;
                    }
                    'u'
                }
                Some('t') => '\t',
                Some('n') => '\n',
                Some('r') => '\r',
                Some('f') => '\u{c}',
                Some(c) => c,
                None => break,
            },
            c => c,
        };
        out.extend(c.encode_utf16(&mut [0; 2]).iter());
    }
    String::from_utf16_lossy(&out)
}

/// What the Android SDK lacks for `platforms` (`android-36`): the `sdkmanager` packages, with
/// `platform-tools` first. Empty when everything is installed.
pub fn missing_packages(sdk: &Path, platforms: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    if !sdk.join("platform-tools").join(exe("adb")).is_file() {
        out.push("platform-tools".to_owned());
    }
    for p in platforms {
        let package = format!("platforms;{p}");
        if !sdk.join("platforms").join(p).join("android.jar").is_file() && !out.contains(&package) {
            out.push(package);
        }
    }
    out
}

/// `arg` as one shell word: as is when only safe characters, else quoted literally for the
/// shell a terminal runs: PowerShell's single quotes on Windows (`'` doubled, no `$` expansion),
/// else POSIX double quotes with `\\ $ ` "` escaped.
fn quote(arg: &str) -> String {
    let safe = |c: char| c.is_ascii_alphanumeric() || "_-./:=+@,%".contains(c);
    if !arg.is_empty() && arg.chars().all(safe) {
        return arg.to_owned();
    }
    if cfg!(windows) {
        return format!("'{}'", arg.replace('\'', "''"));
    }
    let escaped: String =
        arg.chars().flat_map(|c| ("\\$`\"".contains(c).then_some('\\')).into_iter().chain([c])).collect();
    format!("\"{escaped}\"")
}

/// The command that installs `packages` into `sdk`: the SDK's own `sdkmanager` when it has one.
/// `None` for a folder whose name is no valid text: the command would name another one.
pub fn sdkmanager_command(sdk: &Path, packages: &[String]) -> Option<String> {
    let folder = sdk.to_str()?;
    let bin = sdk.join("cmdline-tools/latest/bin").join(if cfg!(windows) { "sdkmanager.bat" } else { "sdkmanager" });
    let program = if bin.is_file() { bin.to_string_lossy().into_owned() } else { "sdkmanager".to_owned() };
    let mut cmd = quote(&program);
    // Windows terminals default to PowerShell, which runs a quoted program only after `&`.
    if cfg!(windows) && cmd.starts_with('\'') {
        cmd.insert_str(0, "& ");
    }
    if !bin.is_file() {
        cmd.push_str(&format!(" --sdk_root={}", quote(folder)));
    }
    for p in packages {
        cmd.push(' ');
        cmd.push_str(&quote(p));
    }
    Some(cmd)
}

/// Locates the adb executable once per process; `OPENIDEA_ADB` overrides.
pub fn adb_executable() -> Option<PathBuf> {
    static ADB: OnceLock<Option<PathBuf>> = OnceLock::new();
    ADB.get_or_init(|| {
        if let Some(explicit) = std::env::var_os("OPENIDEA_ADB").map(PathBuf::from).filter(|p| p.is_file()) {
            return Some(explicit);
        }
        let name = exe("adb");
        if let Some(found) =
            sdk_roots().into_iter().map(|root| root.join("platform-tools").join(&name)).find(|p| p.is_file())
        {
            return Some(found);
        }
        if let Ok(found) = which::which("adb") {
            return Some(found);
        }
        let mut candidates: Vec<PathBuf> = if cfg!(windows) {
            vec![PathBuf::from(r"C:\platform-tools\adb.exe")]
        } else {
            ["/usr/local/bin/adb", "/opt/homebrew/bin/adb", "/usr/bin/adb"].iter().map(PathBuf::from).collect()
        };
        candidates.extend([
            PathBuf::from("/opt/android-sdk/platform-tools/adb"),
            PathBuf::from("/usr/lib/android-sdk/platform-tools/adb"),
        ]);
        candidates.into_iter().find(|p: &PathBuf| p.is_file())
    })
    .clone()
}

fn executable() -> IdeResult<PathBuf> {
    adb_executable().ok_or_else(|| {
        IdeError::unavailable(
            "adb was not found: install the Android SDK platform-tools, or set ANDROID_HOME (or OPENIDEA_ADB)",
        )
    })
}

/// The SDK's `emulator` executable, which starts AVDs.
pub fn emulator_executable() -> Option<PathBuf> {
    let name = exe("emulator");
    sdk_roots().into_iter().map(|root| root.join("emulator").join(&name)).find(|p| p.is_file())
}

/// `sdk`'s adb (the project's SDK, which may be set only in settings), else [`adb_executable`].
fn adb_in(sdk: Option<&Path>) -> IdeResult<PathBuf> {
    match sdk.map(|s| s.join("platform-tools").join(exe("adb"))).filter(|p| p.is_file()) {
        Some(adb) => Ok(adb),
        None => executable(),
    }
}

/// `sdk`'s emulator, else [`emulator_executable`].
fn emulator_in(sdk: Option<&Path>) -> IdeResult<PathBuf> {
    match sdk.map(|s| s.join("emulator").join(exe("emulator"))).filter(|p| p.is_file()) {
        Some(emulator) => Ok(emulator),
        None => emulator(),
    }
}

fn emulator() -> IdeResult<PathBuf> {
    emulator_executable().ok_or_else(|| {
        IdeError::unavailable(
            "the Android emulator was not found: install it with the Android SDK Manager, or set ANDROID_HOME",
        )
    })
}

/// Starts AVD `avd` in its own process group, so it
/// outlives whoever asked: a restarted `flutter daemon`, a closed project, the IDE. Fails when
/// the emulator exits within its first seconds, with what it printed.
pub fn launch_emulator(avd: &str) -> IdeResult<()> {
    start_emulator(&emulator()?, avd, false)
}

/// [`launch_emulator`] with `sdk`'s emulator; with `cold_boot`, ignoring the saved snapshot
/// (`-no-snapshot-load`).
pub fn launch_avd(sdk: Option<&Path>, avd: &str, cold_boot: bool) -> IdeResult<()> {
    start_emulator(&emulator_in(sdk)?, avd, cold_boot)
}

/// What the run device chooser lists: the devices adb knows and the AVDs, each running
/// AVD carrying its emulator's serial. `avd_error` says why there are no AVDs when the
/// emulator is missing or fails, which leaves the devices usable.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidRunTargets {
    pub devices: Vec<AndroidDevice>,
    pub avds: Vec<Avd>,
    pub avd_error: Option<String>,
}

/// Devices and AVDs for the run device chooser, with `sdk`'s tools when it has them.
pub fn run_targets(sdk: Option<&Path>) -> IdeResult<AndroidRunTargets> {
    run_targets_at(sdk, AdbEndpoint::local())
}

/// [`run_targets`] against `endpoint`'s adb server. A remote endpoint lists its devices and
/// running emulators; this computer's AVDs are not offered, as its emulator is not on that server.
pub fn run_targets_at(sdk: Option<&Path>, endpoint: AdbEndpoint) -> IdeResult<AndroidRunTargets> {
    let adb = Adb::with_sdk(sdk, endpoint)?;
    let devices = devices_with(&adb)?;
    let running: Vec<(String, String)> = devices
        .iter()
        // The console answers while the device is still booting (offline to adb).
        .filter(|d| d.serial.starts_with("emulator-"))
        .filter_map(|d| avd::emulator_avd_name_on(&adb, &d.serial).map(|name| (d.serial.clone(), name)))
        .collect();
    if !adb.endpoint().is_local() {
        // Remote running emulators keep their AVD names for the chooser (and its stop action);
        // non-running AVDs of this computer are not on that adb server.
        let avds = running
            .into_iter()
            .map(|(serial, name)| Avd {
                display_name: name.replace('_', " "),
                name,
                api_level: None,
                device: None,
                serial: Some(serial),
                source: String::new(),
            })
            .collect();
        return Ok(AndroidRunTargets { devices, avds, avd_error: None });
    }
    let home = avd_home(|k| std::env::var_os(k));
    let (avds, avd_error) = match emulator_in(sdk).and_then(|e| avd::list_avds(&e, home.as_deref(), &running)) {
        Ok(avds) => (avds, None),
        Err(e) => (Vec::new(), Some(e.message)),
    };
    Ok(AndroidRunTargets { devices, avds, avd_error })
}

/// Asks emulator `serial` (`emulator-5554`) to quit.
pub fn stop_emulator(sdk: Option<&Path>, serial: &str) -> IdeResult<()> {
    stop_emulator_at(sdk, AdbEndpoint::local(), serial)
}

/// [`stop_emulator`] through `endpoint`'s adb server.
pub fn stop_emulator_at(sdk: Option<&Path>, endpoint: AdbEndpoint, serial: &str) -> IdeResult<()> {
    let adb = Adb::with_sdk(sdk, endpoint)?;
    avd::stop_emulator_on(&adb, serial)
}

/// Wi-Fi debugging: pairs with the code (skipped when `code` is empty), then connects to `address`
/// (skipped when empty); returns what adb answered. A device that was paired but not connected
/// fails with both answers: its code is used up, so only the connection is left to retry.
pub fn pair_wifi(sdk: Option<&Path>, pairing_address: &str, code: &str, address: &str) -> IdeResult<Vec<String>> {
    pair_wifi_at(sdk, AdbEndpoint::local(), pairing_address, code, address)
}

/// [`pair_wifi`] through `endpoint`'s adb server.
pub fn pair_wifi_at(
    sdk: Option<&Path>,
    endpoint: AdbEndpoint,
    pairing_address: &str,
    code: &str,
    address: &str,
) -> IdeResult<Vec<String>> {
    let adb = Adb::with_sdk(sdk, endpoint)?;
    let mut answers = Vec::new();
    if !code.trim().is_empty() {
        answers.push(avd::pair_on(&adb, pairing_address, code)?);
    }
    if !address.trim().is_empty() {
        match avd::connect_on(&adb, address) {
            Ok(answer) => answers.push(answer),
            Err(mut e) => {
                answers.push(e.message);
                e.message = answers.join("\n");
                return Err(e);
            }
        }
    }
    Ok(answers)
}

/// Gets app `app` on `serial` ready for a JDWP debugger: started waiting for one when `activity`
/// is given, else a running process of the app (`pid`, or one found); see [`debug`].
pub fn debug_start(
    sdk: Option<&Path>,
    serial: &str,
    app: &str,
    activity: Option<&str>,
    pid: Option<u32>,
    stop_app: bool,
    cancel: &CancellationToken,
) -> IdeResult<AndroidDebugTarget> {
    let adb = Adb::with_sdk(sdk, AdbEndpoint::local())?;
    debug::start_on(&adb, serial, app, activity, pid, stop_app, debug::WAIT, cancel)
}

/// [`debug_start`] through `endpoint`'s adb server. The returned port is on this machine's
/// adb server (callers with a remote endpoint tunnel it to the debugger, see `ide-host`).
#[allow(clippy::too_many_arguments)]
pub fn debug_start_at(
    sdk: Option<&Path>,
    endpoint: AdbEndpoint,
    serial: &str,
    app: &str,
    activity: Option<&str>,
    pid: Option<u32>,
    stop_app: bool,
    cancel: &CancellationToken,
) -> IdeResult<AndroidDebugTarget> {
    let adb = Adb::with_sdk(sdk, endpoint)?;
    debug_start_on(&adb, serial, app, activity, pid, stop_app, cancel)
}

/// [`debug_start`] with an already resolved adb executable/endpoint.
#[allow(clippy::too_many_arguments)]
pub fn debug_start_on(
    adb: &Adb,
    serial: &str,
    app: &str,
    activity: Option<&str>,
    pid: Option<u32>,
    stop_app: bool,
    cancel: &CancellationToken,
) -> IdeResult<AndroidDebugTarget> {
    debug::start_on(adb, serial, app, activity, pid, stop_app, debug::WAIT, cancel)
}

/// Ends what [`debug_start`] set up for `app` on `serial` at `port`: the port forward, and the app
/// when it was started for the session. Does nothing for a session it didn't set up.
pub fn debug_stop(sdk: Option<&Path>, serial: &str, app: &str, port: u16) -> IdeResult<()> {
    debug_stop_at(sdk, AdbEndpoint::local(), serial, app, port)
}

/// [`debug_stop`] through `endpoint`'s adb server.
pub fn debug_stop_at(sdk: Option<&Path>, endpoint: AdbEndpoint, serial: &str, app: &str, port: u16) -> IdeResult<()> {
    let adb = Adb::with_sdk(sdk, endpoint)?;
    debug_stop_on(&adb, serial, app, port)
}

/// [`debug_stop`] with an already resolved adb executable/endpoint.
pub fn debug_stop_on(adb: &Adb, serial: &str, app: &str, port: u16) -> IdeResult<()> {
    debug::stop_on(adb, serial, app, port);
    Ok(())
}

fn start_emulator(emulator: &Path, avd: &str, cold_boot: bool) -> IdeResult<()> {
    if avd.is_empty() || avd.starts_with('-') {
        return Err(IdeError::invalid(format!("'{avd}' is not an AVD name")));
    }
    let name: String = avd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    let log_path = ide_core::private_temp::dir("android")?.join(format!("emulator-{name}.log"));
    let log = std::fs::File::create(&log_path)?;
    let mut cmd = Command::new(emulator);
    cmd.arg("-avd").arg(avd);
    if cold_boot {
        cmd.arg("-no-snapshot-load");
    }
    cmd.stdin(Stdio::null()).stdout(log.try_clone()?).stderr(log);
    let mut child = prepare(own_group(&mut cmd)).spawn()?;
    let deadline = Instant::now() + EMULATOR_STARTUP;
    while Instant::now() < deadline {
        if let Some(status) = child.try_wait()? {
            return Err(IdeError::unavailable(exit_message(&log_path, status)));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    exited().lock().unwrap_or_else(|e| e.into_inner()).remove(avd);
    // Reaps it whenever it ends, noting why for `emulator_exit`.
    let avd = avd.to_owned();
    std::thread::spawn(move || {
        let message = match child.wait() {
            Ok(status) => exit_message(&log_path, status),
            Err(e) => e.to_string(),
        };
        exited().lock().unwrap_or_else(|e| e.into_inner()).insert(avd, message);
    });
    Ok(())
}

/// Why each emulator this process started has ended, by AVD name.
fn exited() -> &'static std::sync::Mutex<std::collections::HashMap<String, String>> {
    static EXITED: OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> = OnceLock::new();
    EXITED.get_or_init(Default::default)
}

/// The last lines the emulator printed, else its exit status.
fn exit_message(log_path: &Path, status: std::process::ExitStatus) -> String {
    let output = std::fs::read_to_string(log_path).unwrap_or_default();
    let tail: Vec<&str> = output.lines().filter(|l| !l.trim().is_empty()).collect();
    let tail = tail[tail.len().saturating_sub(8)..].join("\n");
    if tail.is_empty() { format!("the emulator exited ({status})") } else { tail }
}

/// Why the emulator last started for AVD `avd` has ended; `None` while it runs (or when this
/// process never started it). Lets a wait for it to come online stop early.
pub fn emulator_exit(avd: &str) -> Option<String> {
    exited().lock().unwrap_or_else(|e| e.into_inner()).get(avd).cloned()
}

/// Connected devices, online ones first; starting the adb daemon when needed.
pub fn devices() -> IdeResult<Vec<AndroidDevice>> {
    devices_with(&Adb::local()?)
}

/// [`devices`] with an already resolved adb executable/endpoint.
pub fn devices_on(adb: &Adb) -> IdeResult<Vec<AndroidDevice>> {
    devices_with(adb)
}

fn devices_with(adb: &Adb) -> IdeResult<Vec<AndroidDevice>> {
    let mut cmd = adb.command();
    cmd.args(["devices", "-l"]);
    let out = process::run(cmd, DEVICES, None)?;
    if !out.success {
        let message = out.stderr.trim();
        return Err(IdeError::unavailable(if message.is_empty() {
            "adb devices failed".to_owned()
        } else {
            format!("adb devices failed: {message}")
        }));
    }
    Ok(parse_devices(&out.stdout))
}

/// Empties the device's log buffers (`adb logcat -c`).
pub fn clear_log(serial: &str, cancel: &CancellationToken) -> IdeResult<()> {
    clear_log_on(&Adb::local()?, serial, cancel)
}

/// [`clear_log`] with an already resolved adb executable/endpoint.
pub fn clear_log_on(adb: &Adb, serial: &str, cancel: &CancellationToken) -> IdeResult<()> {
    let mut cmd = adb.serial(serial);
    cmd.args(["logcat", "-c"]);
    let out = process::run(cmd, CLEAR, Some(cancel))?;
    if out.success {
        Ok(())
    } else {
        Err(IdeError::unavailable(format!("adb logcat -c failed: {}", out.stderr.trim())))
    }
}

fn command(adb: &Adb, serial: &str, tail: Option<u32>) -> Command {
    let mut cmd = adb.serial(serial);
    cmd.args(["logcat", "-v", "threadtime"]);
    if let Some(lines) = tail {
        // Recent history first, then follow: `-T <count>` is lines, not an exit.
        cmd.arg("-T").arg(lines.to_string());
    }
    cmd
}

/// Follows `serial`'s log until `cancel` fires, handing lines over in batches.
/// With `clear`, the buffers are emptied first so the window starts clean.
pub fn logcat(
    serial: &str,
    clear: bool,
    cancel: &CancellationToken,
    on_batch: &mut dyn FnMut(Vec<LogcatLine>),
) -> IdeResult<()> {
    logcat_on(&Adb::local()?, serial, clear, cancel, on_batch)
}

/// [`logcat`] with an already resolved adb executable/endpoint.
pub fn logcat_on(
    adb: &Adb,
    serial: &str,
    clear: bool,
    cancel: &CancellationToken,
    on_batch: &mut dyn FnMut(Vec<LogcatLine>),
) -> IdeResult<()> {
    if clear {
        clear_log_on(adb, serial, cancel)?;
    }
    // Per stream, so a switched device starts with its own processes. `ps` runs on the
    // poller's thread: the reader only looks names up, and asks for a read when it misses.
    let names = processes::SharedNames::default();
    let poller = {
        let (adb, serial, cancel) = (adb.clone(), serial.to_owned(), cancel.clone());
        processes::spawn_poller(names.clone(), move || process_list(&adb, &serial, &cancel))
    };
    let mut parse = |text: &str| {
        let mut line = parse_line(text);
        let mut map = processes::lock(&names);
        map.observe(&line);
        line.process_name = map.get(line.pid);
        if line.process_name.is_none() && line.pid > 0 {
            processes::request(&poller);
        }
        Some(line)
    };
    let (ok, stderr) = match process::stream_batched(
        command(adb, serial, Some(TAIL_LINES)),
        cancel,
        BATCH_IDLE,
        BATCH_MAX,
        &mut parse,
        on_batch,
    ) {
        Ok(result) => result,
        // The window closed or switched devices: stopping is the expected end.
        Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled => return Ok(()),
        Err(e) => return Err(e),
    };
    if ok || cancel.is_cancelled() {
        return Ok(());
    }
    // `-T` is old (API 21) but adb forwards logcat options it does not know on
    // very old devices; retry without the history rather than showing nothing.
    let unsupported = stderr.iter().any(|line| {
        line.contains("Unrecognized option") || line.contains("unknown option") || line.contains("Invalid option")
    });
    if unsupported {
        let (ok, stderr) = match process::stream_batched(
            command(adb, serial, None),
            cancel,
            BATCH_IDLE,
            BATCH_MAX,
            &mut parse,
            on_batch,
        ) {
            Ok(result) => result,
            Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled => return Ok(()),
            Err(e) => return Err(e),
        };
        if ok || cancel.is_cancelled() {
            return Ok(());
        }
        return Err(failure(serial, &stderr));
    }
    Err(failure(serial, &stderr))
}

/// The device's running processes by PID; `None` when `ps` could not be read.
fn process_list(adb: &Adb, serial: &str, cancel: &CancellationToken) -> Option<std::collections::HashMap<i32, String>> {
    // Toybox `ps` (Android 8+) lists only the shell's own processes without `-A`;
    // the older toolbox `ps` lists everything and takes no such options.
    for args in [&["ps", "-A", "-o", "PID,NAME"][..], &["ps"][..]] {
        let mut cmd = adb.serial(serial);
        cmd.arg("shell").args(args);
        let out = process::run(cmd, PS, Some(cancel)).ok()?;
        let names = processes::parse_ps(&out.stdout);
        if names.len() > 1 {
            return Some(names);
        }
    }
    None
}

fn failure(serial: &str, stderr: &[String]) -> IdeError {
    let message = stderr.join("\n");
    IdeError::unavailable(if message.trim().is_empty() {
        format!("adb logcat on {serial} stopped")
    } else {
        format!("adb logcat on {serial} stopped: {message}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_env(_: &str) -> Option<std::ffi::OsString> {
        None
    }

    #[test]
    fn sdk_dir_unescapes_properties() {
        assert_eq!(
            sdk_dir("# comment\nsdk.dir=/Users/me/Library/Android/sdk\n").as_deref(),
            Some("/Users/me/Library/Android/sdk")
        );
        assert_eq!(sdk_dir("sdk.dir=C\\:\\\\Android\\\\Sdk").as_deref(), Some("C:\\Android\\Sdk"));
        assert_eq!(sdk_dir(r"sdk.dir=/opt/Jos\u00e9/\ud83d\ude00/sdk").as_deref(), Some("/opt/José/😀/sdk"));
        assert_eq!(
            sdk_dir(r"sdk.dir=C\:\\u00e9\\sdk").as_deref(),
            Some(r"C:\u00e9\sdk"),
            "an escaped backslash, then u"
        );
        assert_eq!(sdk_dir(r"sdk.dir=/opt/\users/sdk").as_deref(), Some("/opt/users/sdk"), "no hex digits");
        assert_eq!(sdk_dir("  sdk.dir : /opt/sdk").as_deref(), Some("/opt/sdk"));
        assert_eq!(sdk_dir("sdk.dir=/opt/sdk ").as_deref(), Some("/opt/sdk "), "Gradle keeps the trailing space");
        assert_eq!(sdk_dir(r"sdk\.dir=/opt/sdk").as_deref(), Some("/opt/sdk"), "an escaped key");
        assert_eq!(sdk_dir("sdk.dir=/old\rsdk.dir=/new").as_deref(), Some("/new"), "old Mac line ends");
        assert_eq!(sdk_dir("sdk.dir=/a\\\r\n  /b\r\nx=1").as_deref(), Some("/a/b"));
        assert_eq!(sdk_dir(r"sdk\=dir=/x"), None);
        assert_eq!(sdk_dir("ndk.dir=/x\nsdk.dir="), None);
        assert_eq!(sdk_dir("sdk.dir=/old\n#sdk.dir=/off\nsdk.dir=/new\n").as_deref(), Some("/new"));
        assert_eq!(sdk_dir("sdk.dir=/old\nsdk.dir=\n"), None);
        assert_eq!(sdk_dir("sdk.dir=/old\nsdk.dir\n"), None, "the key alone");
        assert_eq!(sdk_dir("sdk.dir=/old\nsdk.dir=/opt/\\\n    sdk\n").as_deref(), Some("/opt/sdk"), "continued");
        assert_eq!(sdk_dir("# off \\\nsdk.dir=C\\:\\\\sdk\\\\\nx=1").as_deref(), Some("C:\\sdk\\"), "not continued");
        assert_eq!(sdk_dir("sdk.dirs=/x"), None, "only the sdk.dir key");
    }

    #[test]
    fn sdk_resolution_order() {
        let dir = tempfile::tempdir().unwrap();
        let (project, env_sdk, home) = (dir.path().join("p"), dir.path().join("env-sdk"), dir.path().join("home"));
        let default = home.join(if cfg!(target_os = "macos") { "Library/Android/sdk" } else { "Android/Sdk" });
        for d in [&project, &env_sdk, &default] {
            std::fs::create_dir_all(d).unwrap();
        }
        let env = |k: &str| match k {
            "ANDROID_HOME" => Some(env_sdk.clone().into_os_string()),
            "HOME" | "USERPROFILE" => Some(home.clone().into_os_string()),
            "LOCALAPPDATA" => Some(home.join("AppData/Local").into_os_string()),
            _ => None,
        };
        let props = || {
            std::fs::read_to_string(project.join("local.properties")).ok().and_then(|t| sdk_dir(&t)).map(PathBuf::from)
        };
        // No setting, no local.properties: the environment.
        assert_eq!(
            resolve_sdk("", &project, props(), env),
            Some((env_sdk.clone(), SdkSource::Environment("ANDROID_HOME")))
        );
        let root_only = |k: &str| if k == "ANDROID_SDK_ROOT" { Some(env_sdk.clone().into_os_string()) } else { None };
        assert_eq!(
            resolve_sdk("", &project, props(), root_only),
            Some((env_sdk.clone(), SdkSource::Environment("ANDROID_SDK_ROOT"))),
            "named after the variable that set it"
        );
        // A missing environment folder falls through to the default install.
        let stale = |k: &str| if k == "ANDROID_HOME" { Some("/nonexistent/sdk".into()) } else { env(k) };
        if !cfg!(windows) {
            assert_eq!(resolve_sdk("", &project, props(), stale), Some((default.clone(), SdkSource::Default)));
        }
        // No SDK anywhere.
        assert_eq!(resolve_sdk("", &project, props(), no_env), None);
        // sdk.dir only in local.properties, kept even when it does not exist (reported as missing).
        let missing = dir.path().join("nonexistent").join("from-properties");
        // Escaped as Android Studio writes it (`C\:\\Users\\…` on Windows).
        let escaped = missing.display().to_string().replace('\\', "\\\\").replace(':', "\\:");
        std::fs::write(project.join("local.properties"), format!("sdk.dir={escaped}\n")).unwrap();
        assert_eq!(resolve_sdk("", &project, props(), env), Some((missing.clone(), SdkSource::LocalProperties)));
        // The setting wins, relative to the project, `~` expanded.
        assert_eq!(resolve_sdk(" sdk ", &project, props(), env), Some((project.join("sdk"), SdkSource::Setting)));
        assert_eq!(resolve_sdk("~/x", &project, props(), env), Some((home.join("x"), SdkSource::Setting)));
        let native = if cfg!(windows) { home.join("x") } else { project.join("~\\x") };
        assert_eq!(resolve_sdk("~\\x", &project, props(), env), Some((native, SdkSource::Setting)));
    }

    #[test]
    fn missing_packages_and_sdkmanager_command() {
        let dir = tempfile::tempdir().unwrap();
        let sdk = dir.path().join("my sdk");
        let platforms = vec!["android-36".to_owned(), "android-36".to_owned(), "android-35".to_owned()];
        assert_eq!(
            missing_packages(&sdk, &platforms),
            ["platform-tools", "platforms;android-36", "platforms;android-35"]
        );
        std::fs::create_dir_all(sdk.join("platform-tools")).unwrap();
        std::fs::write(sdk.join("platform-tools").join(exe("adb")), "").unwrap();
        std::fs::create_dir_all(sdk.join("platforms/android-36")).unwrap();
        std::fs::write(sdk.join("platforms/android-36/android.jar"), "").unwrap();
        assert_eq!(missing_packages(&sdk, &platforms), ["platforms;android-35"]);
        let cmd = sdkmanager_command(&sdk, &["platforms;android-35".to_owned()]).unwrap();
        let q = if cfg!(windows) { '\'' } else { '"' };
        assert_eq!(cmd, format!("sdkmanager --sdk_root={q}{}{q} {q}platforms;android-35{q}", sdk.display()));
        let bin = sdk.join("cmdline-tools/latest/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let name = if cfg!(windows) { "sdkmanager.bat" } else { "sdkmanager" };
        std::fs::write(bin.join(name), "").unwrap();
        let cmd = sdkmanager_command(&sdk, &["platform-tools".to_owned()]).unwrap();
        let call = if cfg!(windows) { "& " } else { "" };
        assert_eq!(
            cmd,
            format!("{call}{q}{}{q} platform-tools", bin.join(name).display()),
            "PowerShell's call operator"
        );
    }

    #[test]
    fn install_command_quotes_shell_metacharacters() {
        let q = if cfg!(windows) { '\'' } else { '"' };
        assert_eq!(quote("platform-tools"), "platform-tools");
        assert_eq!(quote("/tmp/android-sdk(backup)"), format!("{q}/tmp/android-sdk(backup){q}"));
        assert_eq!(quote("platforms;android-36"), format!("{q}platforms;android-36{q}"));
        assert_eq!(quote("a&b|c"), format!("{q}a&b|c{q}"));
        if cfg!(windows) {
            // PowerShell expands nothing in single quotes; an apostrophe doubles.
            assert_eq!(quote(r"C:\dev$dev\it's sdk"), r"'C:\dev$dev\it''s sdk'");
        } else {
            assert_eq!(quote("/sdk/$HOME`x`\\\""), "\"/sdk/\\$HOME\\`x\\`\\\\\\\"\"");
        }
        let cmd = sdkmanager_command(Path::new("/tmp/android-sdk(backup)"), &["platform-tools".to_owned()]).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let unnamed = Path::new(std::ffi::OsStr::from_bytes(b"/opt/sdk\xff"));
            assert_eq!(sdkmanager_command(unnamed, &["platform-tools".to_owned()]), None);
        }
        assert_eq!(cmd, format!("sdkmanager --sdk_root={q}/tmp/android-sdk(backup){q} platform-tools"));
    }

    #[test]
    fn adb_candidates_are_absolute() {
        for root in sdk_roots() {
            assert!(root.is_absolute(), "{root:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn device_operations_use_the_given_sdks_tools() {
        use std::os::unix::fs::PermissionsExt;
        let sdk = tempfile::tempdir().unwrap();
        let tool = |rel: &str, body: &str| {
            let path = sdk.path().join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, format!("#!/bin/sh\n{body}")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        // Found nowhere else: an SDK that exists only in settings.
        tool(
            "platform-tools/adb",
            "case \"$*\" in\ndevices*) printf 'List of devices attached\\nSDKONLY1 device model:Only_Here\\n';;\npair*) echo 'Successfully paired to 10.0.0.2:4000';;\n*:5000) echo \"connected to $2\";;\n*) echo \"failed to connect to $2\";;\nesac\n",
        );
        tool("emulator/emulator", "echo Settings_AVD\n");
        let targets = run_targets(Some(sdk.path())).unwrap();
        assert_eq!(targets.devices.iter().map(|d| d.serial.as_str()).collect::<Vec<_>>(), ["SDKONLY1"]);
        assert_eq!(targets.avds.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["Settings_AVD"]);

        let wifi = |pairing, code, address| pair_wifi(Some(sdk.path()), pairing, code, address);
        let (paired, connected) = ("Successfully paired to 10.0.0.2:4000", "connected to 10.0.0.2:5000");
        assert_eq!(wifi("10.0.0.2:4000", "123456", "").unwrap(), [paired]);
        assert_eq!(wifi("", "", "10.0.0.2:5000").unwrap(), [connected]);
        assert_eq!(wifi("10.0.0.2:4000", "123456", "10.0.0.2:5000").unwrap(), [paired, connected]);
        let half = wifi("10.0.0.2:4000", "123456", "10.0.0.2:6000").unwrap_err();
        assert_eq!(half.message, format!("{paired}\nfailed to connect to 10.0.0.2:6000"));
        let refused = wifi("", "", "10.0.0.2:6000").unwrap_err();
        assert_eq!(refused.message, "failed to connect to 10.0.0.2:6000");
    }

    #[cfg(unix)]
    #[test]
    fn an_emulator_that_fails_at_once_says_why_and_one_that_runs_is_left_running() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = |name: &str, body: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{body}")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        };
        let broken = script("broken", "echo \"PANIC: Missing emulator engine for $2\" >&2\nexit 1\n");
        let e = start_emulator(&broken, "Pixel_9", false).unwrap_err();
        assert_eq!(e.message, "PANIC: Missing emulator engine for Pixel_9");

        let args = dir.path().join("args");
        let running =
            script("running", &format!("echo $$ > '{0}.pid'\necho \"$@\" > '{0}'\nexec sleep 30\n", args.display()));
        for (cold, expected) in [(false, "-avd Pixel_9"), (true, "-avd Pixel_9 -no-snapshot-load")] {
            start_emulator(&running, "Pixel_9", cold).unwrap();
            assert_eq!(std::fs::read_to_string(&args).unwrap().trim(), expected);
            assert_eq!(emulator_exit("Pixel_9"), None, "running");
            let pid = std::fs::read_to_string(dir.path().join("args.pid")).unwrap();
            assert!(Command::new("kill").arg(pid.trim()).status().unwrap().success(), "still running");
            let deadline = Instant::now() + Duration::from_secs(5);
            while emulator_exit("Pixel_9").is_none() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            assert!(emulator_exit("Pixel_9").is_some(), "its end is noted");
        }
        assert!(start_emulator(&running, "-help", false).is_err(), "not an option");
    }

    #[test]
    fn executable_is_absolute_when_found() {
        if let Some(adb) = adb_executable() {
            assert!(adb.is_absolute());
            assert!(adb.is_file());
        }
    }

    #[test]
    fn the_endpoint_environment_reaches_every_adb_command() {
        let adb = Adb::from_program("adb", AdbEndpoint::tcp("127.0.0.1", 5038));
        for command in [adb.command(), adb.serial("R5")] {
            let env: std::collections::HashMap<_, _> = command.get_envs().collect();
            assert_eq!(
                env.get(std::ffi::OsStr::new("ANDROID_ADB_SERVER_ADDRESS")).copied().flatten(),
                Some(std::ffi::OsStr::new("127.0.0.1"))
            );
            assert_eq!(
                env.get(std::ffi::OsStr::new("ANDROID_ADB_SERVER_PORT")).copied().flatten(),
                Some(std::ffi::OsStr::new("5038"))
            );
        }
        assert_eq!(
            adb.endpoint().env(),
            [("ANDROID_ADB_SERVER_ADDRESS", "127.0.0.1".to_owned()), ("ANDROID_ADB_SERVER_PORT", "5038".to_owned())]
        );
        let local = Adb::from_program("adb", AdbEndpoint::local());
        assert_eq!(local.command().get_envs().count(), 0);
        assert!(local.endpoint().env().is_empty());
    }
}
