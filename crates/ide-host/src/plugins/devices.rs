//! The `devices` extension point: run devices (simulators, emulators, phones)
//! a plugin lists with a program, offered in a chooser next to the run
//! configurations they apply to.
//!
//! ```toml
//! [[contributes.devices]]
//! id = "ios-simulators"
//! name = "iOS Simulators"
//! command = "/usr/bin/python3"            # prints a JSON array of devices
//! args = ["-I", "./devices/ios.py"]      # `./x` is relative to the package
//! appliesTo = "net\\d+\\.\\d+-ios"      # regex over a configuration's command line
//! runArgs = ["--device", "${device.id}"]
//! env = { SIMULATOR_UDID = "${device.id}" }
//! prepare = ["/usr/bin/python3", "-I", "./devices/boot.py", "${device.id}"]
//! ```
//!
//! `command` and `prepare`'s program are `process:` capabilities like a
//! language server's: a provider is offered only while they are granted, and
//! starts the approved file (checked right before it starts).

use ide_core::{IdeError, IdeResult};
use ide_extension::{
    Capability, Disposable, ExtensionPoint, Package, Placement, Prepared, check_relative, decode, validate_item_id,
};
use ide_language::ProgramPin;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

pub const POINT_ID: &str = "devices";
/// How long a provider may take to list its devices (booting one is `prepare`'s job).
pub const LIST_TIMEOUT: Duration = Duration::from_secs(20);
/// How long getting a device ready may take (booting an emulator).
pub const PREPARE_TIMEOUT: Duration = Duration::from_secs(300);
/// A device list larger than this is not a device list.
const MAX_OUTPUT: u64 = 4 << 20;
const MAX_ARGS: usize = 64;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Decl {
    /// Unique within the plugin.
    pub id: String,
    /// Shown in the chooser (`iOS Simulators`).
    pub name: String,
    /// Program printing a JSON array of devices.
    pub command: String,
    /// Its arguments; `./x` is relative to the package directory.
    #[serde(default)]
    pub args: Vec<String>,
    /// Regular expression matched against a configuration's command line,
    /// arguments and parameters: the chooser shows for the configurations it finds.
    pub applies_to: String,
    /// Appended to the arguments of a run with a device selected; `${device.id}`,
    /// `${device.name}` expand to it.
    #[serde(default)]
    pub run_args: Vec<String>,
    /// Added to the environment of a run or debug session with a device selected
    /// (same expansions).
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Program and arguments that get the chosen device ready before a run or
    /// debug session (boot an emulator) and print the id to use; `${device.id}` expands.
    #[serde(default)]
    pub prepare: Vec<String>,
}

impl Decl {
    /// The programs it starts, each a `process:` capability.
    fn programs(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.command.trim()).chain(self.prepare.first().map(|p| p.trim()))
    }
}

/// A device provider of an enabled plugin, as the UI sees it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProvider {
    pub plugin_id: String,
    pub id: String,
    pub name: String,
    /// Regular expression over a configuration's command line, arguments and parameters.
    pub applies_to: String,
    /// Appended to run arguments; `${device.id}` / `${device.name}` expand.
    pub run_args: Vec<String>,
    /// Added to the environment of runs and debug sessions (same expansions).
    pub env: BTreeMap<String, String>,
}

/// One device a provider listed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    /// Secondary text (`iOS 26.0`).
    #[serde(default)]
    pub detail: Option<String>,
    /// Heading the device is listed under (`iOS Simulators`, `Physical Devices`).
    #[serde(default)]
    pub group: Option<String>,
    /// Booted / connected: preferred when nothing is selected yet.
    #[serde(default)]
    pub running: bool,
}

/// Providers of enabled plugins: (seq, plugin id, package directory, declaration).
#[derive(Default)]
pub struct Devices {
    items: RwLock<Vec<(u64, String, PathBuf, Decl)>>,
    seq: AtomicU64,
}

impl Devices {
    fn add(self: &Arc<Self>, plugin: String, dir: PathBuf, decl: Decl) -> Disposable {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        self.items.write().push((seq, plugin, dir, decl));
        let weak = Arc::downgrade(self);
        Disposable::new(move || {
            if let Some(this) = weak.upgrade() {
                this.items.write().retain(|(s, _, _, _)| *s != seq);
            }
        })
    }
}

pub struct DevicesPoint {
    store: Arc<Devices>,
}

impl DevicesPoint {
    pub fn new(store: Arc<Devices>) -> Self {
        Self { store }
    }
}

impl ExtensionPoint for DevicesPoint {
    fn id(&self) -> &'static str {
        POINT_ID
    }

    fn placement(&self) -> Placement {
        Placement::Workspace
    }

    fn prepare(&self, pkg: &Package, decl: toml::Value) -> Result<Prepared, String> {
        pkg.manifest.needs_api("contributes.devices", 21)?;
        let d: Decl = decode(POINT_ID, decl)?;
        validate_item_id(&d.id, "device provider id")?;
        if d.name.trim().is_empty() || d.name.len() > 128 {
            return Err(format!("device provider {:?}: `name` must be 1–128 bytes", d.id));
        }
        if d.applies_to.trim().is_empty() {
            return Err(format!("device provider {:?} needs `appliesTo`", d.id));
        }
        if d.args.len() > MAX_ARGS || d.prepare.len() > MAX_ARGS || d.run_args.len() > MAX_ARGS {
            return Err(format!("device provider {:?}: at most {MAX_ARGS} arguments", d.id));
        }
        for program in d.programs() {
            if program.is_empty() || program.contains(char::is_whitespace) || program.starts_with("./") {
                return Err(format!(
                    "device provider {:?}: `command` and `prepare[0]` are one installed program (scripts go in the arguments)",
                    d.id
                ));
            }
        }
        let mut prepared = Prepared::new(d.name.clone(), {
            let (store, plugin, dir, d) = (self.store.clone(), pkg.id().to_owned(), pkg.dir.clone(), d.clone());
            move || Ok(store.add(plugin, dir, d))
        })
        .key(d.id.clone());
        for program in d.programs() {
            prepared = prepared.capability(Capability::Process(program.to_owned()));
        }
        for file in d.args.iter().chain(d.prepare.iter().skip(1)).filter_map(|a| a.strip_prefix("./")) {
            let file = Path::new(file);
            check_relative(file, "device provider file")?;
            prepared = prepared.file(file);
        }
        Ok(prepared)
    }
}

type Pins = Arc<RwLock<HashMap<(String, String), ProgramPin>>>;

/// The providers whose programs are granted, and running them.
pub(super) struct DeviceRunner<'a> {
    pub store: &'a Devices,
    pub pins: &'a Pins,
}

impl DeviceRunner<'_> {
    fn pin(&self, plugin: &str, program: &str) -> Option<ProgramPin> {
        self.pins.read().get(&(plugin.to_owned(), Capability::Process(program.to_owned()).to_string())).cloned()
    }

    fn granted(&self, plugin: &str, d: &Decl) -> bool {
        d.programs().all(|p| self.pin(plugin, p).is_some())
    }

    pub fn providers(&self) -> Vec<DeviceProvider> {
        let mut out: Vec<DeviceProvider> = self
            .store
            .items
            .read()
            .iter()
            .filter(|(_, plugin, _, d)| self.granted(plugin, d))
            .map(|(_, plugin, _, d)| DeviceProvider {
                plugin_id: plugin.clone(),
                id: d.id.clone(),
                name: d.name.clone(),
                applies_to: d.applies_to.clone(),
                run_args: d.run_args.clone(),
                env: d.env.clone(),
            })
            .collect();
        out.sort_by(|a, b| (&a.plugin_id, &a.id).cmp(&(&b.plugin_id, &b.id)));
        out
    }

    fn find(&self, plugin: &str, provider: &str) -> IdeResult<(PathBuf, Decl)> {
        self.store
            .items
            .read()
            .iter()
            .find(|(_, p, _, d)| p == plugin && d.id == provider)
            .map(|(_, _, dir, d)| (dir.clone(), d.clone()))
            .ok_or_else(|| IdeError::not_found(format!("plugin {plugin:?} has no device provider {provider:?}")))
    }

    /// The approved file of `program`, checked now.
    fn program(&self, plugin: &str, program: &str) -> IdeResult<PathBuf> {
        let pin = self.pin(plugin, program).ok_or_else(|| {
            IdeError::unavailable(format!("allow process:{program} for plugin {plugin} in Settings › Plugins"))
        })?;
        pin.verify().map(Path::to_path_buf).map_err(IdeError::unavailable)
    }

    /// Runs the provider's list command (blocking, up to [`LIST_TIMEOUT`]) in `cwd`.
    pub fn list(&self, plugin: &str, provider: &str, cwd: Option<&Path>) -> IdeResult<Vec<Device>> {
        let (dir, d) = self.find(plugin, provider)?;
        let program = self.program(plugin, d.command.trim())?;
        let args = resolve_args(&dir, &d.args, None);
        let out = run(&d.name, &program, &args, cwd, LIST_TIMEOUT)?;
        serde_json::from_slice(&out)
            .map_err(|e| IdeError::unavailable(format!("{}: expected a JSON array of devices ({e})", d.name)))
    }

    /// Gets `device` ready (boots an emulator) with the provider's `prepare` and
    /// returns the id to run with: the last line it prints, else `device`.
    pub fn prepare(&self, plugin: &str, provider: &str, device: &str, cwd: Option<&Path>) -> IdeResult<String> {
        let (dir, d) = self.find(plugin, provider)?;
        let Some((program, args)) = d.prepare.split_first() else { return Ok(device.to_owned()) };
        let program = self.program(plugin, program.trim())?;
        let args = resolve_args(&dir, args, Some(device));
        let out = run(&d.name, &program, &args, cwd, PREPARE_TIMEOUT)?;
        let out = String::from_utf8_lossy(&out);
        Ok(out.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or(device).to_owned())
    }
}

/// Resolves `./x` manifest paths relative to `package` first, and expands `${device.id}`
/// only on non-path arguments so a device id starting with `./` is never rewritten into
/// a package path.
fn resolve_args(package: &Path, args: &[String], device: Option<&str>) -> Vec<std::ffi::OsString> {
    args.iter()
        .map(|arg| match arg.strip_prefix("./") {
            Some(rel) => package.join(rel).into_os_string(),
            None => match device {
                Some(id) => arg.replace("${device.id}", id).into(),
                None => arg.into(),
            },
        })
        .collect()
}

/// Runs `program` with `args` and returns its standard output; an error with its standard
/// error when it fails or outlives `timeout`.
fn run(
    name: &str,
    program: &Path,
    args: &[std::ffi::OsString],
    cwd: Option<&Path>,
    timeout: Duration,
) -> IdeResult<Vec<u8>> {
    use std::sync::mpsc;
    let failed = |e: &dyn std::fmt::Display| IdeError::unavailable(format!("{name}: {e}"));
    let mut cmd = Command::new(program);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    ide_core::process::prepare(&mut cmd);
    ide_core::process::own_group(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| failed(&e))?;
    let (tx, rx) = mpsc::channel::<(bool, Option<Vec<u8>>)>();
    type Pipe = Option<Box<dyn Read + Send>>;
    let pipes: [(bool, u64, Pipe); 2] = [
        (true, MAX_OUTPUT, child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>)),
        (false, 64 << 10, child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>)),
    ];
    for (is_out, limit, pipe) in pipes {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            if let Some(pipe) = pipe {
                let mut pipe = pipe.take(limit);
                while let Ok(n @ 1..) = pipe.read(&mut buf) {
                    if tx.send((is_out, Some(buf[..n].to_vec()))).is_err() {
                        return;
                    }
                }
            }
            let _ = tx.send((is_out, None));
        });
    }
    drop(tx);
    let (mut out, mut err, mut open) = (Vec::new(), Vec::new(), 2);
    let deadline = Instant::now() + timeout;
    let mut drain_until = None;
    let status = loop {
        if drain_until.is_none()
            && let Some(status) = child.try_wait().map_err(|e| failed(&e))?
        {
            drain_until = Some((status, Instant::now() + Duration::from_secs(2)));
        }
        if let Some((status, until)) = drain_until
            && (open == 0 || Instant::now() >= until)
        {
            break status;
        }
        if drain_until.is_none() && Instant::now() >= deadline {
            ide_core::process::kill_tree(&mut child);
            return Err(failed(&format!("no answer within {} s", timeout.as_secs())));
        }
        match rx.recv_timeout(Duration::from_millis(25)) {
            Ok((is_out, Some(chunk))) => if is_out { &mut out } else { &mut err }.extend(chunk),
            Ok((_, None)) => open -= 1,
            Err(_) => {}
        }
    };
    if !status.success() {
        let err = String::from_utf8_lossy(&err);
        let reason = err.trim();
        return Err(failed(&if reason.is_empty() { status.to_string() } else { reason.to_owned() }));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn decl(command: &str, args: &[&str], prepare: &[&str]) -> Decl {
        Decl {
            id: "sims".into(),
            name: "Simulators".into(),
            command: command.into(),
            args: args.iter().map(|a| a.to_string()).collect(),
            applies_to: "-ios".into(),
            run_args: vec![],
            env: BTreeMap::new(),
            prepare: prepare.iter().map(|a| a.to_string()).collect(),
        }
    }

    /// A store with `d` from plugin `p` in `dir`, and `granted` programs pinned.
    #[cfg(unix)]
    fn fixture(dir: &Path, d: Decl, granted: &[&str]) -> (Arc<Devices>, Pins, Disposable) {
        let store: Arc<Devices> = Arc::default();
        let added = store.add("p".into(), dir.to_path_buf(), d);
        let pins: Pins = Arc::default();
        for program in granted {
            let cap = Capability::Process((*program).into()).to_string();
            pins.write().insert(("p".into(), cap), ProgramPin::approve(*program).unwrap());
        }
        (store, pins, added)
    }

    #[cfg(unix)]
    #[test]
    fn lists_what_the_program_prints() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("list.sh"),
            r#"echo '[{"id":"A1","name":"iPhone 17","group":"iOS 26.0","running":true},{"id":"B2","name":"iPad"}]'"#,
        )
        .unwrap();
        let (store, pins, _keep) = fixture(dir.path(), decl("/bin/sh", &["./list.sh"], &[]), &["/bin/sh"]);
        let runner = DeviceRunner { store: &store, pins: &pins };
        assert_eq!(runner.providers().len(), 1);
        let devices = runner.list("p", "sims", None).unwrap();
        assert_eq!(devices.len(), 2);
        assert_eq!(devices[0].group.as_deref(), Some("iOS 26.0"));
        assert!(devices[0].running && !devices[1].running);
    }

    #[cfg(unix)]
    #[test]
    fn ungranted_providers_are_hidden_and_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (store, pins, _keep) = fixture(dir.path(), decl("/bin/sh", &["-c", "echo []"], &[]), &[]);
        let runner = DeviceRunner { store: &store, pins: &pins };
        assert!(runner.providers().is_empty());
        let err = runner.list("p", "sims", None).unwrap_err();
        assert!(err.message.contains("allow process:/bin/sh"), "{}", err.message);
    }

    #[cfg(unix)]
    #[test]
    fn failures_carry_the_reason() {
        let dir = tempfile::tempdir().unwrap();
        let (store, pins, _keep) =
            fixture(dir.path(), decl("/bin/sh", &["-c", "echo xcrun missing >&2; exit 3"], &[]), &["/bin/sh"]);
        let err = DeviceRunner { store: &store, pins: &pins }.list("p", "sims", None).unwrap_err();
        assert!(err.message.contains("xcrun missing"), "{}", err.message);
        let (store, pins, _keep) = fixture(dir.path(), decl("/bin/echo", &["not json"], &[]), &["/bin/echo"]);
        let err = DeviceRunner { store: &store, pins: &pins }.list("p", "sims", None).unwrap_err();
        assert!(err.message.contains("JSON array"), "{}", err.message);
    }

    #[cfg(unix)]
    #[test]
    fn prepare_answers_the_id_to_run_with() {
        let dir = tempfile::tempdir().unwrap();
        let (store, pins, _keep) = fixture(dir.path(), decl("/bin/sh", &[], &[]), &["/bin/sh"]);
        let runner = DeviceRunner { store: &store, pins: &pins };
        assert_eq!(runner.prepare("p", "sims", "avd:Pixel", None).unwrap(), "avd:Pixel");
        let boots = decl("/bin/sh", &[], &["/bin/sh", "-c", "echo booting ${device.id}; echo emulator-5554"]);
        let (store, pins, _keep) = fixture(dir.path(), boots, &["/bin/sh"]);
        let runner = DeviceRunner { store: &store, pins: &pins };
        assert_eq!(runner.prepare("p", "sims", "avd:Pixel", None).unwrap(), "emulator-5554");
    }

    #[test]
    fn declarations_need_api_1_21_capabilities_and_their_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("devices")).unwrap();
        std::fs::write(dir.path().join("devices/list.py"), "").unwrap();
        let package = |engine: &str| {
            let src = format!("id = \"sims\"\nname = \"Sims\"\nversion = \"0.1.0\"\nengines.openidea = \"{engine}\"\n");
            Package::new(ide_extension::Manifest::parse(&src).unwrap(), dir.path().to_path_buf())
        };
        let pkg = package("^1.21");
        let point = DevicesPoint::new(Arc::default());
        let toml = |s: &str| -> toml::Value { toml::from_str(s).unwrap() };
        let minimal = "id = \"x\"\nname = \"X\"\ncommand = \"/bin/sh\"\nappliesTo = \"x\"\n";
        let old = point.prepare(&package("^1.20"), toml(minimal)).unwrap_err();
        assert!(old.contains("contributes.devices is new in plugin API 1.21"), "{old}");
        let kebab = point.prepare(&pkg, toml("id = \"x\"\nname = \"X\"\ncommand = \"/bin/sh\"\napplies-to = \"x\"\n"));
        assert!(kebab.is_err(), "unknown fields are refused");
        let ok = point
            .prepare(
                &pkg,
                toml("id = \"ios\"\nname = \"iOS\"\ncommand = \"/usr/bin/python3\"\nargs = [\"-I\", \"./devices/list.py\"]\nappliesTo = \"-ios$\"\nprepare = [\"/bin/sh\", \"./devices/list.py\"]\n"),
            )
            .unwrap();
        assert_eq!(
            ok.capabilities,
            [Capability::Process("/usr/bin/python3".into()), Capability::Process("/bin/sh".into())]
        );
        assert_eq!(ok.files, [PathBuf::from("devices/list.py"), PathBuf::from("devices/list.py")]);
        let script =
            point.prepare(&pkg, toml("id = \"x\"\nname = \"X\"\ncommand = \"./list.sh\"\nappliesTo = \"x\"\n"));
        assert!(script.unwrap_err().contains("one installed program"));
        let escape = point.prepare(
            &pkg,
            toml("id = \"x\"\nname = \"X\"\ncommand = \"/bin/sh\"\nargs = [\"./../x\"]\nappliesTo = \"x\"\n"),
        );
        assert!(escape.is_err());
    }

    #[test]
    fn resolve_args_does_not_rewrite_device_id_as_package_path() {
        let pkg = Path::new("/plugins/mobile");
        let args = vec!["./boot.sh".into(), "${device.id}".into(), "--id=${device.id}".into()];
        let resolved = resolve_args(pkg, &args, Some("./../escape"));
        assert_eq!(
            resolved,
            vec![
                pkg.join("boot.sh").into_os_string(),
                std::ffi::OsString::from("./../escape"),
                std::ffi::OsString::from("--id=./../escape"),
            ]
        );
    }
}
