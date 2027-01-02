//! Installed JDKs and the jdtls launch configuration that depends on them.

use crate::apply::merge_init_options;
use crate::home_dir;
use ide_language::LanguageServerConfig;
use serde_json::json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A JDK home and its feature version (8, 11, 17, 21…).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Jdk {
    pub major: u32,
    pub home: PathBuf,
}

pub(crate) fn server_jdk_incomplete_message(jdk: &Jdk, min_java: u32) -> String {
    format!(
        "The language server JDK ({}) must be a full JDK with jdk.compiler, jdk.jdi and jdk.unsupported for Java language support and debugging. jdtls needs JDK {min_java} or newer. Download JDK {min_java}, choose a full JDK in {SERVER_JDK_SETTING}, or set it to Auto.",
        jdk.home.display()
    )
}

/// `JAVA_VERSION="21.0.3"` (or `"1.8.0_372"`) from a JDK's `release` file.
pub fn parse_release(release: &str) -> Option<u32> {
    let line = release.lines().find_map(|l| l.trim().strip_prefix("JAVA_VERSION="))?;
    parse_version(line)
}

/// The feature version of `21.0.3` or `1.8.0_372` (quotes and spaces allowed).
fn parse_version(version: &str) -> Option<u32> {
    let v = version.trim().trim_matches('"');
    let mut parts = v.split(['.', '_', '-', '+']);
    let first: u32 = parts.next()?.parse().ok()?;
    if first == 1 { parts.next()?.parse().ok() } else { Some(first) }
}

/// The JDK at `home` (or a macOS bundle), if it has a `release` file (JDK 7+) or a
/// version in `rt.jar`'s manifest (JDK 6) and `bin/java`.
pub fn jdk_at(home: &Path) -> Option<Jdk> {
    let bundle_home = home.join("Contents/Home");
    let home = if bundle_home.is_dir() { bundle_home.as_path() } else { home };
    if !home.join("bin").join(crate::exe("java")).is_file() {
        return None;
    }
    let major = std::fs::read_to_string(home.join("release"))
        .ok()
        .and_then(|release| parse_release(&release))
        .or_else(|| rt_jar_version(home))?;
    Some(Jdk { major, home: crate::launch_path(home).unwrap_or_else(|_| home.to_path_buf()) })
}

/// The JDK at `path`, or in its only subfolder: a folder chosen one level above the JDK home
/// (vfox's `v-21.0.2/` holding `java-21.0.2/`, an archive unpacked into a folder of its own).
pub fn jdk_at_or_inside(path: &Path) -> Option<Jdk> {
    jdk_at(path).or_else(|| {
        let mut dirs = std::fs::read_dir(path).ok()?.flatten().filter(|e| e.path().is_dir());
        let only = dirs.next()?;
        if dirs.next().is_some() {
            return None;
        }
        jdk_at(&only.path())
    })
}

/// vfox's Java installs: `<home>/cache/java/v-<version>/<name>-<version>`, with `<home>` from
/// `VFOX_HOME`, else `~/.vfox` (`~/.version-fox` in older releases).
fn vfox_jdk_homes(env: &dyn Fn(&str) -> Option<std::ffi::OsString>, home: Option<&Path>) -> Vec<PathBuf> {
    let vfox_homes: Vec<PathBuf> = match env("VFOX_HOME") {
        Some(dir) => vec![PathBuf::from(dir)],
        None => home.map(|h| vec![h.join(".vfox"), h.join(".version-fox")]).unwrap_or_default(),
    };
    let mut out = Vec::new();
    for versions in vfox_homes.iter().map(|h| h.join("cache/java")) {
        let Ok(entries) = std::fs::read_dir(&versions) else { continue };
        let mut versions: Vec<PathBuf> =
            entries.flatten().filter(|e| e.file_name().to_string_lossy().starts_with("v-")).map(|e| e.path()).collect();
        versions.sort();
        for version in versions {
            let Ok(inner) = std::fs::read_dir(&version) else { continue };
            for dir in inner.flatten().map(|e| e.path()).filter(|p| p.is_dir()) {
                out.extend([dir.join("Contents/Home"), dir]);
            }
        }
    }
    out
}

/// JDK 6 predates the `release` file; `rt.jar`'s manifest has `Specification-Version: 1.6`.
fn rt_jar_version(home: &Path) -> Option<u32> {
    let rt = [home.join("jre/lib/rt.jar"), home.join("lib/rt.jar")].into_iter().find(|p| p.is_file())?;
    let mut zip = zip::ZipArchive::new(std::fs::File::open(rt).ok()?).ok()?;
    let mut manifest = zip.by_name("META-INF/MANIFEST.MF").ok()?;
    let mut text = String::new();
    std::io::Read::read_to_string(&mut manifest, &mut text).ok()?;
    text.lines().find_map(|line| line.trim().strip_prefix("Specification-Version:").and_then(parse_version))
}

struct JavaProbe {
    modified: std::time::SystemTime,
    len: u64,
    permissions: std::fs::Permissions,
    at: Instant,
    runnable: bool,
}

static JAVA_PROBES: Mutex<BTreeMap<PathBuf, JavaProbe>> = Mutex::new(BTreeMap::new());

/// How long `java -version` may take before the JDK counts as unable to run. The first
/// run of a JDK can be slow: Rosetta translates an x86_64 JDK on Apple silicon, and
/// malware scans check a freshly downloaded one. Excluded, a project's JDK 8 leaves its
/// `JavaSE-1.8` to a newer JDK, and APIs JDK 8 has (`jdk.nashorn`) stop resolving.
const JAVA_PROBE_TIMEOUT: Duration = if cfg!(test) { Duration::from_secs(15) } else { Duration::from_secs(30) };

/// Metadata can describe a JDK built for another architecture. Probe the executable
/// before giving it to JDT, with a short cache shared by server and project selection.
pub(crate) fn java_runs(java: &Path) -> bool {
    let Ok(metadata) = java.metadata() else { return false };
    let Ok(modified) = metadata.modified() else { return false };
    {
        let probes = JAVA_PROBES.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(probe) = probes.get(java)
            && probe.modified == modified
            && probe.len == metadata.len()
            && probe.permissions == metadata.permissions()
            // An executable that ran keeps running while it is unchanged; probing it again
            // on a busy machine (jdtls indexing, an antivirus scan) can time out and turn
            // a working JDK into "cannot run" until the next probe.
            && (probe.runnable || probe.at.elapsed() < RESCAN_AFTER)
        {
            return probe.runnable;
        }
    }
    let runnable = crate::exec::query(java, &["-version"], JAVA_PROBE_TIMEOUT).is_some();
    JAVA_PROBES.lock().unwrap_or_else(|e| e.into_inner()).insert(
        java.to_path_buf(),
        JavaProbe { modified, len: metadata.len(), permissions: metadata.permissions(), at: Instant::now(), runnable },
    );
    runnable
}

/// First runnable Java installation in discovery order, including standalone JREs.
pub fn java_runtime(jdks: &[Jdk], min_java: u32) -> Option<&Jdk> {
    jdks.iter().find(|j| j.major >= min_java && java_runs(&java_executable(&j.home)))
}

fn project_jdk_is_usable(jdk: &Jdk) -> bool {
    jdk.home.join("bin").join(crate::exe("javac")).is_file()
        && (jdk.major < 9 || ide_core::java_runtime::supports_java_bundles(&jdk.home))
        && java_runs(&java_executable(&jdk.home))
}

pub(crate) fn server_jdk_error(jdk: &Jdk, min_java: u32) -> Option<String> {
    server_jdk_metadata_error(jdk, min_java).or_else(|| java_execution_error(&java_executable(&jdk.home)))
}

pub(crate) fn server_jdk_metadata_error(jdk: &Jdk, min_java: u32) -> Option<String> {
    if jdk.major < min_java {
        Some(server_jdk_too_old_message(jdk, min_java))
    } else if !ide_core::java_runtime::supports_java_bundles(&jdk.home) {
        Some(server_jdk_incomplete_message(jdk, min_java))
    } else {
        None
    }
}

pub(crate) fn java_execution_error(java: &Path) -> Option<String> {
    (!java_runs(java)).then(|| {
        format!(
            "The language server Java executable ({}) cannot run on this machine. Choose a working JDK in {SERVER_JDK_SETTING}, or set it to Auto.",
            java.display()
        )
    })
}

fn children(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> =
        std::fs::read_dir(dir).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    out.sort();
    out
}

fn jdk_homes(root: &Path) -> impl Iterator<Item = PathBuf> {
    children(root)
        .into_iter()
        .flat_map(|dir| [dir.join("Contents/Home"), dir.join("libexec/openjdk.jdk/Contents/Home"), dir])
}

/// The JDKs in the folder that holds each of `homes`: unpacked side by side
/// (`D:\jdks\jdk-21`, `D:\jdks\jdk8`), only one of them is in `JAVA_HOME` or on `PATH`.
fn jdk_homes_beside(homes: &[PathBuf]) -> Vec<PathBuf> {
    homes
        .iter()
        // `/usr` runs Java too, but holds no JDKs beside it.
        .filter(|home| jdk_at(home).is_some())
        .filter_map(|home| if home.ends_with("Contents/Home") { home.ancestors().nth(3) } else { home.parent() })
        .flat_map(jdk_homes)
        // Other programs in that folder can bring a Java runtime of their own.
        .filter(|home| home.join("bin").join(crate::exe("javac")).is_file())
        .collect()
}

/// Vendor directories JDK installers use on Windows, under `Program Files`
/// and (per-user installs) `%LOCALAPPDATA%\Programs`.
const WINDOWS_VENDORS: &[&str] =
    &["Java", "Eclipse Adoptium", "Microsoft", "Zulu", "Amazon Corretto", "BellSoft", "Semeru", "OpenJDK"];

/// Folders the IDE downloads JDKs into ([`add_jdk_root`]).
static EXTRA_ROOTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Scans the JDKs in `dir` (one per subfolder) too, e.g. where Download JDK puts them.
pub fn add_jdk_root(dir: &Path) {
    let mut roots = EXTRA_ROOTS.lock().unwrap_or_else(|e| e.into_inner());
    if !roots.iter().any(|r| r == dir) {
        roots.push(dir.to_path_buf());
    }
}

/// JDK homes added by hand (Settings › SDKs › Add JDK from Disk…).
static ADDED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Sets the JDK homes added by hand; the next scan lists them (a change drops the cached scan).
pub fn set_added_jdks(homes: impl IntoIterator<Item = PathBuf>) {
    let homes: Vec<PathBuf> = homes.into_iter().filter(|h| !h.as_os_str().is_empty()).collect();
    let mut added = ADDED.lock().unwrap_or_else(|e| e.into_inner());
    if *added != homes {
        *added = homes;
        drop(added);
        *JDKS.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// Whether `home` is a JDK added by hand.
pub fn is_added(home: &Path) -> bool {
    let added = ADDED.lock().unwrap_or_else(|e| e.into_inner());
    added.iter().any(|h| jdk_at(h).is_some_and(|j| j.home == home))
}

/// Whether `home` lies in a folder registered with [`add_jdk_root`].
pub fn is_downloaded(home: &Path) -> bool {
    let roots = EXTRA_ROOTS.lock().unwrap_or_else(|e| e.into_inner());
    roots.iter().any(|r| home.starts_with(r) || ide_core::canonicalize(r).is_ok_and(|r| home.starts_with(r)))
}

/// JDK homes in the usual install locations (macOS `JavaVirtualMachines`,
/// `/usr/lib/jvm`, SDKMAN, mise, asdf, vfox, IDEA's `~/.jdks`, Homebrew, Windows vendor
/// directories, the IDE's downloads), `JAVA_HOME` first, then the `java` on `PATH`; last the
/// ones beside those two.
fn scan() -> Vec<Jdk> {
    let mut homes: Vec<PathBuf> = Vec::new();
    if let Some(h) = std::env::var_os("JAVA_HOME") {
        homes.push(PathBuf::from(h));
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    if let Some(java) = std::env::split_paths(&path).map(|d| d.join(crate::exe("java"))).find(|j| j.is_file()) {
        // Through symlinks (`/usr/bin/java`, Homebrew, SDKMAN `current`) to `<home>/bin/java`.
        if let Some(home) = crate::launch_path(&java).ok().and_then(|j| j.parent()?.parent().map(Path::to_path_buf)) {
            homes.push(home);
        }
    }
    let beside = jdk_homes_beside(&homes);
    let home = home_dir();
    let mut roots: Vec<PathBuf> = vec![
        PathBuf::from("/Library/Java/JavaVirtualMachines"),
        PathBuf::from("/usr/lib/jvm"),
        PathBuf::from("/opt/homebrew/opt"),
        PathBuf::from("/usr/local/opt"),
    ];
    if let Some(h) = &home {
        roots.extend([h.join("Library/Java/JavaVirtualMachines"), h.join(".jdks"), h.join(".sdkman/candidates/java")]);
    }
    roots.extend(EXTRA_ROOTS.lock().unwrap_or_else(|e| e.into_inner()).iter().cloned());
    if cfg!(windows) {
        let bases = ["ProgramFiles", "ProgramW6432", "LOCALAPPDATA"].into_iter().filter_map(|v| {
            let dir = PathBuf::from(std::env::var_os(v)?);
            Some(if v == "LOCALAPPDATA" { dir.join("Programs") } else { dir })
        });
        for base in bases {
            roots.extend(WINDOWS_VENDORS.iter().map(|v| base.join(v)));
        }
    }
    for (i, root) in roots.iter().enumerate() {
        // `ProgramFiles` and `ProgramW6432` are usually the same directory.
        if roots[..i].contains(root) {
            continue;
        }
        homes.extend(jdk_homes(root));
    }
    // mise keeps a macOS JDK as its bundle (`<version>/Contents/Home`), asdf flattens it.
    for (dir, _) in ide_core::version_managers::installs(ide_core::version_managers::Tool::Java) {
        homes.extend([dir.join("Contents/Home"), dir]);
    }
    homes.extend(vfox_jdk_homes(&|name| std::env::var_os(name), home.as_deref()));
    homes.extend(ADDED.lock().unwrap_or_else(|e| e.into_inner()).iter().cloned());
    homes.extend(beside);
    let mut out: Vec<Jdk> = Vec::new();
    for h in homes {
        if let Some(jdk) = jdk_at(&h)
            && !out.iter().any(|j| j.home == jdk.home)
        {
            out.push(jdk);
        }
    }
    out
}

/// How long a scan that found no JDK able to run jdtls is reused before
/// [`jdtls_jdks`] scans again.
const RESCAN_AFTER: Duration = Duration::from_secs(10);

struct Scan {
    at: Instant,
    jdks: Arc<[Jdk]>,
}

static JDKS: Mutex<Option<Scan>> = Mutex::new(None);

fn rescan(slot: &mut Option<Scan>) -> Arc<[Jdk]> {
    slot.insert(Scan { at: Instant::now(), jdks: scan().into() }).jdks.clone()
}

/// Scans for installed JDKs again (Settings › Detect again).
pub fn rescan_jdks() -> Arc<[Jdk]> {
    rescan(&mut JDKS.lock().unwrap_or_else(|e| e.into_inner()))
}

/// Installed JDKs (scanned on first use; [`jdtls_jdks`] may refresh them).
pub fn installed_jdks() -> Arc<[Jdk]> {
    let mut slot = JDKS.lock().unwrap_or_else(|e| e.into_inner());
    match &*slot {
        Some(s) => s.jdks.clone(),
        None => rescan(&mut slot),
    }
}

/// Like [`installed_jdks`], but while none can run jdtls (on Java `min_java`)
/// the list is rescanned (at most every [`RESCAN_AFTER`]), so a JDK installed
/// after startup is picked up when the server is restarted.
pub fn jdtls_jdks(min_java: u32, data_dir: &Path) -> Arc<[Jdk]> {
    let (installed, expired) = {
        let mut slot = JDKS.lock().unwrap_or_else(|e| e.into_inner());
        match &*slot {
            Some(s) => (s.jdks.clone(), s.at.elapsed() >= RESCAN_AFTER),
            None => (rescan(&mut slot), false),
        }
    };
    let installed = if expired && jdtls_runtime(&installed, min_java).is_none() { rescan_jdks() } else { installed };
    runtime_candidates(&installed, data_dir).into()
}

/// Runtime-only downloads are never registered as project discovery roots.
pub fn language_server_runtimes_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("language-server-runtimes")
}

fn runtime_candidates(installed: &[Jdk], data_dir: &Path) -> Vec<Jdk> {
    let mut jdks = installed.to_vec();
    jdks.extend(jdk_homes(&language_server_runtimes_dir(data_dir)).filter_map(|home| jdk_at(&home)));
    jdks
}

/// For a server with `max-java`: when the `JAVA_HOME` it would get (its env,
/// else the IDE's) is a newer JDK, points it at the newest of `jdks` that fits.
pub fn cap_java_home(cfg: &mut LanguageServerConfig, jdks: &[Jdk]) {
    let Some(max) = cfg.max_java else { return };
    let current = cfg.env.get("JAVA_HOME").cloned().or_else(|| std::env::var("JAVA_HOME").ok());
    if current.as_deref().and_then(|h| jdk_at(Path::new(h))).is_some_and(|j| j.major <= max) {
        return;
    }
    if let Some(jdk) = jdks.iter().filter(|j| j.major <= max).max_by_key(|j| j.major) {
        cfg.env.insert("JAVA_HOME".into(), jdk.home.to_string_lossy().into_owned());
    }
}

/// Oldest Java version jdtls runs on when its install can't tell (its launcher's check).
pub const JDTLS_MIN_JAVA: u32 = 21;

/// The JDK to run jdtls with: the first found that is new enough (`JAVA_HOME` wins).
pub fn jdtls_runtime(jdks: &[Jdk], min_java: u32) -> Option<&Jdk> {
    jdks.iter().find(|j| server_jdk_error(j, min_java).is_none())
}

/// The Java version the jdtls that `cfg` launches needs: the highest any of its
/// bundles requires, never below [`JDTLS_MIN_JAVA`]. Its launcher only checks
/// for 21, but the Eclipse platform it ships moves on (1.63 needs 25), and on
/// an older JDK the server dies resolving its bundles.
pub fn jdtls_min_java(cfg: &LanguageServerConfig) -> u32 {
    jdtls_required_java(cfg).unwrap_or(JDTLS_MIN_JAVA)
}

/// [`jdtls_min_java`] when the installed jdtls tells; `None` when none is
/// installed or its bundles can't be read.
pub fn jdtls_required_java(cfg: &LanguageServerConfig) -> Option<u32> {
    crate::jdtls::script_for(cfg)
        .and_then(|script| Some(script.parent()?.parent()?.to_path_buf()))
        .and_then(|home| bundles_min_java(&home))
        .map(|v| v.max(JDTLS_MIN_JAVA))
}

/// Per install: (plugins directory mtime, its requirement).
static BUNDLE_JAVA: Mutex<BTreeMap<PathBuf, (std::time::SystemTime, Option<u32>)>> = Mutex::new(BTreeMap::new());

/// Highest Java version required by the bundles in `home`'s `plugins` (or Homebrew's
/// `libexec/plugins`); `None` when there are none to read.
fn bundles_min_java(home: &Path) -> Option<u32> {
    let plugins = [home.join("plugins"), home.join("libexec").join("plugins")].into_iter().find(|p| p.is_dir())?;
    let modified = std::fs::metadata(&plugins).and_then(|m| m.modified()).ok()?;
    let mut cache = BUNDLE_JAVA.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, v)) = cache.get(&plugins)
        && *at == modified
    {
        return *v;
    }
    let required = std::fs::read_dir(&plugins)
        .ok()?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "jar"))
        .filter_map(|jar| jar_manifest(&jar))
        .filter_map(|manifest| manifest_min_java(&manifest))
        .max();
    cache.insert(plugins, (modified, required));
    required
}

fn jar_manifest(jar: &Path) -> Option<String> {
    use std::io::Read;
    let mut zip = zip::ZipArchive::new(std::fs::File::open(jar).ok()?).ok()?;
    let mut entry = zip.by_name("META-INF/MANIFEST.MF").ok()?;
    let mut text = String::new();
    entry.read_to_string(&mut text).ok()?;
    Some(text)
}

/// The Java version an OSGi bundle manifest requires: its `osgi.ee` capability
/// (`version=25`), else the oldest of its `Bundle-RequiredExecutionEnvironment`s.
fn manifest_min_java(manifest: &str) -> Option<u32> {
    // Long headers continue on lines starting with a space.
    let mut headers: Vec<String> = Vec::new();
    for line in manifest.lines() {
        match (line.strip_prefix(' '), headers.last_mut()) {
            (Some(rest), Some(last)) => last.push_str(rest),
            _ => headers.push(line.to_owned()),
        }
    }
    let header = |name: &str| headers.iter().find_map(|h| h.strip_prefix(name)?.strip_prefix(':')).map(str::trim);
    if let Some(caps) = header("Require-Capability") {
        let ee = caps.split(',').filter(|c| c.trim_start().starts_with("osgi.ee")).find_map(|c| {
            let v = c.split("version=").nth(1)?;
            let digits: String = v.chars().take_while(char::is_ascii_digit).collect();
            digits.parse::<u32>().ok()
        });
        if ee.is_some() {
            return ee;
        }
    }
    header("Bundle-RequiredExecutionEnvironment")?
        .split(',')
        .filter_map(|ee| ee.trim().strip_prefix("JavaSE-"))
        .filter_map(|v| if v == "1.8" { Some(8) } else { v.parse().ok() })
        .min()
}

/// jdtls `java.configuration.runtimes`: one JDK per Java version (the first
/// found, i.e. `JAVA_HOME` wins), named after its execution environment, so a
/// project targeting Java 21 compiles against a JDK 21 rather than the JDK
/// jdtls itself runs on.
pub fn runtimes(jdks: &[Jdk]) -> Vec<serde_json::Value> {
    let mut by_major: BTreeMap<u32, &Jdk> = BTreeMap::new();
    for j in jdks.iter().filter(|jdk| project_jdk_is_usable(jdk)) {
        by_major.entry(j.major).or_insert(j);
    }
    by_major
        .into_iter()
        .filter(|(major, _)| *major >= 8)
        .map(|(major, j)| {
            let name = if major == 8 { "JavaSE-1.8".to_owned() } else { format!("JavaSE-{major}") };
            json!({ "name": name, "path": j.home.to_string_lossy() })
        })
        .collect()
}

/// Stable FNV-1a hash of a path, for per-workspace directories.
fn path_key(p: &Path) -> String {
    text_key(&p.to_string_lossy())
}

fn text_key(text: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in text.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// Adds `arg` as its own `--jvm-arg`, unless the user already set the property it
/// carries: a value of theirs wins, and a second call adds nothing.
fn set_jvm_property(args: &mut Vec<String>, arg: &str) {
    let key = arg.split('=').next().unwrap_or(arg);
    let taken = args.iter().enumerate().any(|(i, a)| {
        let value =
            a.strip_prefix("--jvm-arg=").or_else(|| (i > 0 && args[i - 1] == "--jvm-arg").then_some(a.as_str()));
        value.is_some_and(|a| a.split('=').next() == Some(key))
    });
    if !taken {
        args.push(format!("--jvm-arg={arg}"));
    }
}

fn add_jdtls_proxy_args(args: &mut Vec<String>, proxy: &ide_core::proxy_settings::ProxySettings) {
    for arg in proxy.jvm_args() {
        set_jvm_property(args, &arg);
    }
}

const METADATA_PROPERTY: &str = "java.import.generatesMetadataFilesAtProjectRoot";

/// JDK 25's `ZipFile` validates the ZIP64 extra field, and jars written by older tools
/// carry a size that check rejects: ECJ reports the dependency as "cannot be read or is
/// not a valid ZIP file", the project using it gets a build path error, and every project
/// depending on that one stops compiling — aspectjweaver 1.8.10 stalls a whole Maven
/// build that way, while the same jar loads fine on IDEA's JBR 21. This is how 25 is told
/// to behave the same.
const ZIP64_LENIENCY: &str = "-Djdk.util.zip.disableZip64ExtraFieldValidation=true";

/// jdtls: its Eclipse workspace (`-data`) lives under the IDE's data
/// directory, one per server root, and no Eclipse metadata is written into
/// the project; it runs on a JDK `min_java`+ (via `JAVA_HOME`, which its
/// launcher reads), installed JDKs are registered as runtimes and `bundles`
/// (e.g. the java-debug plugin jar) are loaded into the server. The project
/// JDK, when set, is the default runtime and preferred for running the server;
/// `server_jdk` (the user's choice for the server alone) overrides that.
#[allow(clippy::too_many_arguments)]
pub fn configure_jdtls(
    cfg: &mut LanguageServerConfig,
    server_root: &Path,
    data_dir: &Path,
    jdks: &[Jdk],
    project_jdk: Option<&Jdk>,
    server_jdk: Option<&Jdk>,
    min_java: u32,
    bundles: &[PathBuf],
    lombok: Option<&Path>,
) {
    if cfg.name != "jdtls" {
        return;
    }
    // A Lombok agent from the user's JVM arguments wins.
    let own_agent = crate::lombok::agent_in_args(cfg.args.iter().map(String::as_str));
    let agent = own_agent.as_deref().or(lombok);
    let generated_workspace = !cfg.args.iter().any(|a| a == "-data");
    if generated_workspace {
        // ECJ builds incrementally: classes compiled without (or with another) Lombok
        // agent would be kept, so each agent gets its own workspace and a full build.
        let mut key = match agent {
            Some(jar) => format!("{}-{}", path_key(server_root), path_key(jar)),
            None => path_key(server_root),
        };
        if let Some(paths) = cfg.settings.as_ref().and_then(|s| s.pointer("/java/project/sourcePaths")) {
            // Invisible projects retain a cached resource tree across restarts.
            // A different source model needs a clean import, including new folders.
            key.push_str(&format!("-sources-{}", text_key(&paths.to_string())));
        }
        if let Some(output) = cfg.settings.as_ref().and_then(|s| s.pointer("/java/project/outputPath")) {
            key.push_str(&format!("-out-{}", text_key(&output.to_string())));
        }
        if let Some(libs) = cfg.settings.as_ref().and_then(|s| s.pointer("/java/project/referencedLibraries")) {
            key.push_str(&format!("-libs-{}", text_key(&libs.to_string())));
        }
        // Buildship can read the persisted Java home before applying new Gradle preferences.
        if let Some(home) = cfg
            .settings
            .as_ref()
            .and_then(|s| s.pointer("/java/import/gradle/java/home"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            key.push_str(&format!("-gradle-jvm-{}", text_key(home)));
        }
        let dir = data_dir.join("lsp").join("jdtls").join(key);
        cfg.args.extend(["-data".to_owned(), dir.to_string_lossy().into_owned()]);
    }
    // jdtls reads this one as a system property (its file-system bundle
    // relocates .project / .classpath / .settings into the workspace).
    if !cfg.args.iter().any(|a| a.contains(METADATA_PROPERTY)) {
        cfg.args.push(format!("--jvm-arg=-D{METADATA_PROPERTY}=false"));
    }
    if own_agent.is_none()
        && let Some(jar) = lombok
    {
        cfg.args.push(format!("--jvm-arg=-javaagent:{}", jar.to_string_lossy()));
    }
    crate::jdtls::add_default_vm_args(&mut cfg.args);
    // jdtls resolves Maven dependencies through its own HTTP client, and a JVM reads none
    // of the `HTTP_PROXY` / `HTTPS_PROXY` it inherits: pass the same proxy as system
    // properties. One the user set in their own JVM arguments wins.
    add_jdtls_proxy_args(&mut cfg.args, &ide_core::proxy_settings::proxy());
    // ECJ reads the project's jars with the server JVM's own zip reader, so a jar JDK 25
    // refuses to open takes the whole Maven build with it. IDEA never notices: its JBR 21
    // accepts the same file.
    set_jvm_property(&mut cfg.args, ZIP64_LENIENCY);
    let managed = language_server_runtimes_dir(data_dir);
    let managed = ide_core::canonicalize(&managed).unwrap_or(managed);
    let mut excluded_jdks = Vec::new();
    let project_jdks: Vec<_> = project_jdk
        .into_iter()
        .chain(jdks)
        .filter(|jdk| !jdk.home.starts_with(&managed) || project_jdk == Some(*jdk))
        .filter(|jdk| {
            if project_jdk_is_usable(jdk) {
                true
            } else {
                excluded_jdks.push(jdk.home.clone());
                false
            }
        })
        .cloned()
        .collect();
    let project_jdk = project_jdk.filter(|jdk| project_jdks.contains(jdk));
    let mut all: Vec<Jdk> = Vec::new();
    for j in project_jdk.into_iter().chain(jdks).chain(server_jdk) {
        if !all.contains(j) {
            all.push(j.clone());
        }
    }
    let jdks = all.as_slice();
    // A server that already runs somewhere needs no JDK of this machine.
    if cfg.launch_error.is_none() && cfg.connect.is_none() {
        // A `JAVA_HOME` the config inherits (e.g. the project's JDK 8 for
        // compilation) must not run jdtls: a chosen `server_jdk`, else any
        // usable JDK, replaces it when it probes as too old or incomplete for
        // the server (issue #2227). A `JAVA_HOME` that cannot be probed is the
        // user's call and is left untouched.
        let env_jdk = cfg.env.get("JAVA_HOME").and_then(|home| jdk_at(Path::new(home)));
        if cfg.env.contains_key("JAVA_HOME") && env_jdk.is_none() {
            // Unresolvable explicit value: keep it, jdtls reports what it finds.
        } else {
            let existing = env_jdk.filter(|jdk| server_jdk_error(jdk, min_java).is_none());
            let runtime = if let Some(jdk) = server_jdk {
                server_jdk_error(jdk, min_java).map_or(Ok(jdk), Err)
            } else if let Some(jdk) = existing.as_ref() {
                Ok(jdk)
            } else {
                jdtls_runtime(jdks, min_java).ok_or_else(|| missing_runtime_message(jdks, min_java))
            };
            match runtime {
                Ok(jdk) => {
                    cfg.env.insert("JAVA_HOME".to_owned(), jdk.home.to_string_lossy().into_owned());
                }
                Err(e) => cfg.launch_error = Some(e),
            }
        }
    }
    let mut runtimes = runtimes(&project_jdks);
    if let Some(project) = project_jdk.or_else(|| pick_jdk(&project_jdks, project_java_version(server_root))) {
        let name = if project.major == 8 { "JavaSE-1.8".to_owned() } else { format!("JavaSE-{}", project.major) };
        for r in &mut runtimes {
            if r["name"] == name {
                r["path"] = json!(project.home.to_string_lossy());
                r["default"] = json!(true);
            }
        }
    }
    if generated_workspace && !excluded_jdks.is_empty() {
        // JDT retains VM installs in its workspace even after they leave the runtime list.
        excluded_jdks.sort();
        excluded_jdks.dedup();
        let key = text_key(&json!(excluded_jdks).to_string());
        let data = cfg.args.iter().position(|a| a == "-data").unwrap() + 1;
        cfg.args[data].push_str(&format!("-runtimes-{key}"));
    }
    if !runtimes.is_empty() {
        merge_init_options(cfg, json!({ "settings": { "java": { "configuration": { "runtimes": runtimes } } } }));
    }
    if !bundles.is_empty() {
        let bundles: Vec<String> = bundles.iter().map(|b| b.to_string_lossy().into_owned()).collect();
        merge_init_options(cfg, json!({ "bundles": bundles }));
    }
}

/// Where the JDK that runs jdtls is chosen, named as the settings dialog shows it.
const SERVER_JDK_SETTING: &str = "Settings › Languages & Frameworks › Java › Language Server › JDK";

/// `found JDK 8, 17` / `no JDK was found`.
fn found_jdks(jdks: &[Jdk]) -> String {
    let mut found: Vec<u32> = jdks.iter().map(|j| j.major).collect();
    found.sort_unstable();
    found.dedup();
    if found.is_empty() {
        "no JDK was found".to_owned()
    } else {
        let list: Vec<String> = found.iter().map(u32::to_string).collect();
        format!("found JDK {}", list.join(", "))
    }
}

// The UI offers "Download JDK N" for messages saying "needs JDK N or newer".
fn missing_runtime_message(jdks: &[Jdk], min_java: u32) -> String {
    format!(
        "jdtls needs JDK {min_java} or newer to run ({}). Download JDK {min_java}, or pick an installed one in \
         {SERVER_JDK_SETTING} (it restarts automatically); the project can still target an older Java version.",
        found_jdks(jdks)
    )
}

fn server_jdk_too_old_message(jdk: &Jdk, min_java: u32) -> String {
    format!(
        "The language server JDK ({}, JDK {}) is too old: jdtls needs JDK {min_java} or newer. Download JDK \
         {min_java}, choose another one in {SERVER_JDK_SETTING}, or set it to Auto.",
        jdk.home.display(),
        jdk.major
    )
}

/// Why a module targeting Java `release` can't be built or run with the installed
/// JDKs (none is that new), or `None` when one is (or the release is unknown).
pub fn missing_jdk_message(jdks: &[Jdk], release: Option<u32>) -> Option<String> {
    let release = release?;
    if jdks.iter().any(|j| j.major >= release) {
        return None;
    }
    Some(format!(
        "This project targets Java {release}: it needs JDK {release} or newer ({}). Download JDK {release}, or \
         choose a Project JDK in Settings › Languages & Frameworks › Java.",
        found_jdks(jdks)
    ))
}

/// The `java` launcher of a JDK home.
pub fn java_executable(home: &Path) -> PathBuf {
    home.join("bin").join(crate::exe("java"))
}

/// The JDK to run a project targeting Java `release` with: that exact version,
/// else the oldest newer one, else the newest installed (`None`: any, newest).
pub fn pick_jdk(jdks: &[Jdk], release: Option<u32>) -> Option<&Jdk> {
    let newest = jdks.iter().max_by_key(|j| j.major);
    let Some(release) = release else { return newest };
    jdks.iter()
        .find(|j| j.major == release)
        .or_else(|| jdks.iter().filter(|j| j.major > release).min_by_key(|j| j.major))
        .or(newest)
}

/// Java version a Maven / Gradle module targets: the compiler plugin's `<release>`,
/// `<maven.compiler.release|source|target>`, else `<java.version>` (which reaches the compiler
/// through a parent such as spring-boot-starter-parent), Gradle toolchains
/// (`JavaLanguageVersion.of(21)`) or `sourceCompatibility`. A module that sets none inherits
/// it: from the local Maven parent it names, or from the Gradle build one folder up.
pub fn project_java_version(module_dir: &Path) -> Option<u32> {
    let mut dir = module_dir.to_path_buf();
    let mut pom = read_pom(&dir.join("pom.xml"));
    // Bounded: a broken pair of poms can name each other as parents.
    for _ in 0..16 {
        if let Some(version) = own_java_version(&dir, pom.as_deref()) {
            return Some(version);
        }
        (dir, pom) = parent_build(&dir, pom.as_deref())?;
    }
    None
}

fn read_pom(file: &Path) -> Option<String> {
    let text = std::fs::read_to_string(file).ok()?;
    Some(if text.contains("<!--") { crate::lombok::strip_xml_comments(&text) } else { text })
}

/// Keep the actual parent POM: `relativePath` can name a file other than `pom.xml`.
fn parent_build(module: &Path, pom: Option<&str>) -> Option<(PathBuf, Option<String>)> {
    if let Some(pom) = pom {
        let block = |text: &str| Some(text.split_once("<parent>")?.1.split_once("</parent>")?.0.to_owned());
        let declared = block(pom)?;
        let mut file = match xml_value(&declared, "relativePath") {
            // Empty: Maven takes the parent from the repository only.
            Some(path) if path.is_empty() => return None,
            Some(path) => module.join(path),
            None if declared.contains("<relativePath") => return None,
            None => module.join("../pom.xml"),
        };
        if file.is_dir() {
            file.push("pom.xml");
        }
        let file = ide_core::canonicalize(&file).ok()?;
        // `spring-boot-starter-parent` from the repository isn't the pom that happens to be there.
        let found = read_pom(&file)?;
        let own = found.replacen(&block(&found).unwrap_or_default(), "", 1);
        let dir = file.parent()?;
        return (xml_value(&own, "artifactId") == xml_value(&declared, "artifactId"))
            .then(|| (dir.to_path_buf(), Some(found)));
    }
    let parent = module.parent()?;
    let gradle = |dir: &Path, names: &[&str]| names.iter().any(|n| dir.join(n).is_file());
    (gradle(module, &["build.gradle.kts", "build.gradle"])
        && gradle(parent, &["settings.gradle.kts", "settings.gradle", "build.gradle.kts", "build.gradle"]))
    .then(|| (parent.to_path_buf(), read_pom(&parent.join("pom.xml"))))
}

fn own_java_version(module_dir: &Path, pom: Option<&str>) -> Option<u32> {
    if let Some(pom) = pom {
        for tag in
            ["release", "maven.compiler.release", "maven.compiler.source", "maven.compiler.target", "java.version"]
        {
            if let Some(v) = xml_value(pom, tag).and_then(|v| parse_java_version(&v)) {
                return Some(v);
            }
        }
    }
    for name in ["build.gradle.kts", "build.gradle"] {
        let Ok(text) = std::fs::read_to_string(module_dir.join(name)) else { continue };
        let text = ide_core::gradle::strip_comments(&text);
        for key in ["JavaLanguageVersion.of(", "jvmToolchain("] {
            if let Some(i) = text.find(key) {
                let rest = &text[i + key.len()..];
                if let Some(v) = parse_java_version(rest.split(')').next().unwrap_or_default()) {
                    return Some(v);
                }
            }
        }
        for key in ["sourceCompatibility", "targetCompatibility"] {
            for (i, _) in text.match_indices(key) {
                let rest = text[i + key.len()..].trim_start_matches([' ', '\t']);
                let rest = rest.strip_prefix('=').map_or(rest, str::trim_start);
                let token: String = rest
                    .chars()
                    .take_while(|&c| !c.is_whitespace() && !matches!(c, ';' | '}'))
                    .collect::<String>()
                    .trim_matches(['\'', '"'])
                    .replace("JavaVersion.VERSION_", "");
                if let Some(v) = parse_java_version(&token.replace('_', ".")) {
                    return Some(v);
                }
            }
        }
    }
    None
}

pub(crate) fn xml_value(text: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let start = text.find(&open)? + open.len();
    let end = text[start..].find('<')?;
    Some(text[start..start + end].trim().to_owned())
}

/// `21`, `"17"`, `1.8`, `'11'` → feature version.
fn parse_java_version(v: &str) -> Option<u32> {
    let v = v.trim().trim_matches(['"', '\'']);
    let mut parts = v.split('.');
    let first: u32 = parts.next()?.trim().parse().ok()?;
    if first == 1 { parts.next()?.trim().parse().ok() } else { Some(first) }
}

#[cfg(test)]
pub(crate) fn write_test_java(home: &Path) {
    let java = java_executable(home);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(&java, "#!/bin/sh\necho 'openjdk version 25'\n").unwrap();
        std::fs::set_permissions(java, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    #[cfg(windows)]
    {
        static BINARY: std::sync::OnceLock<tempfile::TempDir> = std::sync::OnceLock::new();
        let dir = BINARY.get_or_init(|| {
            let dir = tempfile::tempdir().unwrap();
            let source = dir.path().join("java.rs");
            std::fs::write(&source, "fn main() {}\n").unwrap();
            assert!(
                std::process::Command::new("rustc")
                    .arg(source)
                    .arg("-o")
                    .arg(dir.path().join("java.exe"))
                    .status()
                    .unwrap()
                    .success()
            );
            dir
        });
        std::fs::copy(dir.path().join("java.exe"), java).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vfox_installs_are_found_under_its_home() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("user");
        let jdk21 = test_jdk(&home, 21, ".vfox/cache/java/v-21.0.2/java-21.0.2");
        let jdk17 = test_jdk(&home, 17, ".version-fox/cache/java/v-17.0.9/java-17.0.9");
        test_jdk(&home, 11, ".vfox/cache/java/current/java-11");
        let found = |env: &dyn Fn(&str) -> Option<std::ffi::OsString>| -> Vec<Jdk> {
            vfox_jdk_homes(env, Some(&home)).iter().filter_map(|h| jdk_at(h)).collect()
        };
        // `~/.vfox` and the older `~/.version-fox`; only the `v-<version>` folders.
        assert_eq!(found(&|_| None), [jdk21.clone(), jdk17]);
        // `VFOX_HOME` moves it.
        let moved = tmp.path().join("elsewhere");
        let jdk25 = test_jdk(&moved, 25, "cache/java/v-25/java-25");
        let env = |name: &str| (name == "VFOX_HOME").then(|| moved.clone().into_os_string());
        assert_eq!(found(&env), [jdk25]);
    }

    #[test]
    fn a_jdk_is_found_in_the_only_folder_of_the_one_chosen() {
        let tmp = tempfile::tempdir().unwrap();
        let jdk = test_jdk(tmp.path(), 21, "v-21.0.2/java-21.0.2");
        assert_eq!(jdk_at(&tmp.path().join("v-21.0.2")), None);
        assert_eq!(jdk_at_or_inside(&tmp.path().join("v-21.0.2")), Some(jdk.clone()));
        assert_eq!(jdk_at_or_inside(&jdk.home), Some(jdk));
        // Two folders: which one is meant is unknown.
        test_jdk(tmp.path(), 17, "v-21.0.2/other");
        assert_eq!(jdk_at_or_inside(&tmp.path().join("v-21.0.2")), None);
    }

    #[test]
    fn java_runtime_accepts_a_jre_without_a_compiler() {
        let tmp = tempfile::tempdir().unwrap();
        let jre = test_jdk(tmp.path(), 17, "jre");
        std::fs::remove_file(jre.home.join("bin").join(crate::exe("javac"))).unwrap();
        let jdks = [test_jdk(tmp.path(), 11, "old"), jre.clone()];
        assert_eq!(java_runtime(&jdks, 17), Some(&jre));
        assert_eq!(java_runtime(&jdks, 21), None);
    }

    #[test]
    fn jdk_6_is_detected_from_the_rt_jar_manifest() {
        use std::io::Write;
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("jdk6");
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::create_dir_all(home.join("jre/lib")).unwrap();
        std::fs::write(home.join("bin").join(crate::exe("java")), "").unwrap();
        let mut zip = zip::ZipWriter::new(std::fs::File::create(home.join("jre/lib/rt.jar")).unwrap());
        zip.start_file("META-INF/MANIFEST.MF", zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(b"Manifest-Version: 1.0\r\nSpecification-Version: 1.6\r\n\r\n").unwrap();
        zip.finish().unwrap();
        let jdk = jdk_at(&home).expect("JDK 6 has no release file");
        assert_eq!(jdk.major, 6);
        assert_eq!(jdk.home, ide_core::canonicalize(&home).unwrap());
    }

    fn test_jdk(root: &Path, major: u32, name: &str) -> Jdk {
        let home = root.join(name.trim_start_matches('/'));
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::write(
            home.join("release"),
            format!("JAVA_VERSION=\"{major}\"\nMODULES=\"java.base jdk.compiler jdk.jdi jdk.unsupported\"\n"),
        )
        .unwrap();
        write_test_java(&home);
        std::fs::write(home.join("bin").join(crate::exe("javac")), "").unwrap();
        // `jdk_at` reports the canonical home; `configure_jdtls` writes it to
        // JAVA_HOME, so tests compare against the same real path (macOS
        // /var→/private/var, Windows 8.3 short names).
        let home = ide_core::canonicalize(home).unwrap();
        Jdk { major, home }
    }

    #[cfg(unix)]
    #[test]
    fn gradle_import_workspace_follows_the_effective_jvm() {
        use ide_core::settings::{GradleDistribution, Settings};

        let data = tempfile::tempdir().unwrap();
        let root = data.path();
        std::fs::write(root.join("build.gradle"), "plugins { id 'java' }").unwrap();
        let eight = test_jdk(root, 8, "jdk8");
        let latest = test_jdk(root, 25, "jdk25");
        let link = root.join("gradle");
        let switch = |version: &str| {
            let home = root.join(format!("gradle-{version}"));
            std::fs::create_dir_all(home.join("bin")).unwrap();
            std::fs::create_dir_all(home.join("lib")).unwrap();
            std::fs::write(home.join("bin/gradle"), "").unwrap();
            std::fs::write(home.join(format!("lib/gradle-launcher-{version}.jar")), "").unwrap();
            if link.exists() {
                std::fs::remove_file(&link).unwrap();
            }
            std::os::unix::fs::symlink(home, &link).unwrap();
        };
        let workspace = |jdk: &Jdk, override_jvm: Option<&Jdk>, custom: bool| {
            let mut cfg: LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
            if custom {
                cfg.args = vec!["-data".into(), "/custom".into()];
            }
            let mut settings = Settings::default();
            settings.languages.java.jdk = jdk.home.display().to_string();
            let gradle = &mut settings.languages.java.gradle;
            gradle.distribution = GradleDistribution::Local;
            gradle.home = link.display().to_string();
            if let Some(jvm) = override_jvm {
                gradle.jvm = jvm.home.display().to_string();
            }
            crate::apply::configure_gradle_runtime(&mut cfg, root, root, &settings);
            assert_eq!(
                cfg.settings.as_ref().unwrap()["java"]["import"]["gradle"]["java"]["home"],
                json!(override_jvm.unwrap_or(jdk).home)
            );
            configure_jdtls(&mut cfg, root, root, &[], Some(jdk), None, 25, &[], None);
            cfg.args.windows(2).find(|a| a[0] == "-data").unwrap()[1].clone()
        };

        switch("8.14.7");
        let old = workspace(&eight, None, false);
        switch("9.9.4");
        let new = workspace(&latest, None, false);
        assert_ne!(old, new, "Buildship retains the previous Java home in the workspace");
        assert_eq!(new, workspace(&latest, None, false));
        assert_eq!(new, workspace(&eight, Some(&latest), false));
        assert_eq!(workspace(&latest, None, true), "/custom");
    }

    #[test]
    fn unmanaged_source_models_have_separate_jdtls_workspaces() {
        let data = tempfile::tempdir().unwrap();
        let workspace = |paths: Option<serde_json::Value>| {
            let mut cfg: LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
            if let Some(paths) = paths {
                cfg.settings = Some(json!({"java": {"project": {"sourcePaths": paths}}}));
            }
            configure_jdtls(&mut cfg, Path::new("/project"), data.path(), &[], None, None, 25, &[], None);
            cfg.args.windows(2).find(|a| a[0] == "-data").unwrap()[1].clone()
        };
        let inferred = workspace(None);
        let source = workspace(Some(json!(["src/main/java"])));
        let tests = workspace(Some(json!(["src/main/java", "src/test/java"])));
        assert_ne!(inferred, source);
        assert_ne!(source, tests);
        assert_eq!(source, workspace(Some(json!(["src/main/java"]))));
        assert_eq!(inferred, workspace(None), "build-tool projects retain their existing cache key");
    }

    #[test]
    fn a_running_jdtls_needs_no_jdk_here() {
        let data = tempfile::tempdir().unwrap();
        let launch_error = |toml: &str| {
            let mut cfg: LanguageServerConfig = toml::from_str(toml).unwrap();
            configure_jdtls(&mut cfg, Path::new("/project"), data.path(), &[], None, None, 25, &[], None);
            cfg.launch_error
        };
        assert!(launch_error("name = 'jdtls'\ncommand = 'jdtls'").is_some());
        assert_eq!(launch_error("name = 'jdtls'\ncommand = 'jdtls'\nconnect = '127.0.0.1:5036'"), None);
    }

    #[test]
    fn provisioning_runtime_preserves_implicit_project_jdk() {
        let data = tempfile::tempdir().unwrap();
        let project_root = data.path().join("tools/jdks");
        let project_home = project_root.join("temurin-21");
        std::fs::create_dir_all(project_home.join("bin")).unwrap();
        std::fs::write(
            project_home.join("release"),
            "JAVA_VERSION=\"21.0.1\"\nMODULES=\"java.base jdk.compiler jdk.jdi jdk.unsupported\"\n",
        )
        .unwrap();
        write_test_java(&project_home);
        std::fs::write(project_home.join("bin").join(crate::exe("javac")), "").unwrap();
        let project = jdk_at(&project_home).unwrap();
        let discover = || jdk_homes(&project_root).filter_map(|home| jdk_at(&home)).collect::<Vec<_>>();
        let installed = discover();
        assert_eq!(pick_jdk(&installed, None), Some(&project));
        assert!(jdtls_runtime(&runtime_candidates(&installed, data.path()), 25).is_none());
        let home = language_server_runtimes_dir(data.path()).join("temurin-25");
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::write(
            home.join("release"),
            "JAVA_VERSION=\"25.0.1\"\nMODULES=\"java.base jdk.compiler jdk.jdi jdk.unsupported\"\n",
        )
        .unwrap();
        write_test_java(&home);
        std::fs::write(home.join("bin").join(crate::exe("javac")), "").unwrap();
        let candidates = runtime_candidates(&installed, data.path());
        assert_eq!(jdtls_runtime(&candidates, 25).unwrap().major, 25);
        assert_eq!(jdtls_runtime(&candidates, 21), Some(&project));
        assert_eq!(pick_jdk(&discover(), None), Some(&project));
        let explicit = jdk_at(&home).unwrap();
        assert_eq!(pick_jdk(std::slice::from_ref(&explicit), None), Some(&explicit));
        let mut cfg: LanguageServerConfig = serde_json::from_value(json!({"name":"jdtls", "command":"jdtls"})).unwrap();
        configure_jdtls(&mut cfg, data.path(), data.path(), &candidates, None, None, 25, &[], None);
        assert_eq!(cfg.env["JAVA_HOME"], explicit.home.to_string_lossy());
        let options = serde_json::to_string(&cfg.initialization_options).unwrap();
        assert!(!options.contains("temurin-25"), "runtime-only JDK must not become a compiler runtime");
        assert_eq!(
            cfg.initialization_options.as_ref().unwrap()["settings"]["java"]["configuration"]["runtimes"][0]["default"]
                .as_bool(),
            Some(true)
        );
    }

    #[test]
    fn jdtls_rejects_jre_for_auto_explicit_and_managed_runtimes() {
        let tmp = tempfile::tempdir().unwrap();
        let jre = test_jdk(tmp.path(), 25, "jre");
        std::fs::write(jre.home.join("release"), "JAVA_VERSION=\"25\"\nMODULES=\"java.base java.compiler\"\n").unwrap();
        let jdk = test_jdk(tmp.path(), 25, "jdk");
        let installed = [jre.clone(), jdk.clone()];
        assert_eq!(jdtls_runtime(&installed, 25), Some(&jdk));
        assert!(jdtls_runtime(std::slice::from_ref(&jre), 25).is_none());
        let managed = language_server_runtimes_dir(tmp.path()).join("temurin-25");
        std::fs::create_dir_all(managed.parent().unwrap()).unwrap();
        std::fs::rename(&jre.home, &managed).unwrap();
        assert!(jdtls_runtime(&runtime_candidates(&[], tmp.path()), 25).is_none());
        let jre = jdk_at(&managed).unwrap();
        for env_override in [false, true] {
            let mut cfg: LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
            if env_override {
                cfg.env.insert("JAVA_HOME".into(), jre.home.to_string_lossy().into_owned());
            }
            configure_jdtls(&mut cfg, tmp.path(), tmp.path(), &installed[1..], None, Some(&jre), 25, &[], None);
            let err = cfg.launch_error.unwrap();
            assert!(
                err.contains("full JDK with jdk.compiler, jdk.jdi and jdk.unsupported")
                    && err.contains("Download JDK 25")
                    && err.contains(SERVER_JDK_SETTING),
                "{err}"
            );
        }
        std::fs::write(
            managed.join("release"),
            "JAVA_VERSION=\"25\"\nMODULES=\"java.base jdk.compiler jdk.jdi jdk.unsupported\"\n",
        )
        .unwrap();
        assert!(jdtls_runtime(&runtime_candidates(&[], tmp.path()), 25).is_some());
    }

    #[test]
    fn implicit_compiler_default_matches_project_pick_with_duplicate_versions() {
        let fixtures = tempfile::tempdir().unwrap();
        let installed = [test_jdk(fixtures.path(), 21, "/jdk21a"), test_jdk(fixtures.path(), 21, "/jdk21b")];
        let server = test_jdk(fixtures.path(), 25, "/custom-server-runtime");
        let mut cfg: LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &installed, None, Some(&server), 25, &[], None);
        let opts = serde_json::to_value(cfg.initialization_options.unwrap()).unwrap();
        assert_eq!(
            opts["settings"]["java"]["configuration"]["runtimes"],
            json!([{
                "name": "JavaSE-21", "path": pick_jdk(&installed, None).unwrap().home, "default": true
            }])
        );
        assert_eq!(cfg.env["JAVA_HOME"], server.home.to_string_lossy());
    }

    #[test]
    fn release_versions() {
        assert_eq!(parse_release("IMPLEMENTOR=\"x\"\nJAVA_VERSION=\"21.0.3\"\n"), Some(21));
        assert_eq!(parse_release("JAVA_VERSION=\"1.8.0_372\""), Some(8));
        assert_eq!(parse_release("JAVA_VERSION=\"25\""), Some(25));
        assert_eq!(parse_release("OTHER=1"), None);
    }

    #[cfg(unix)]
    #[test]
    fn issue_1668_unrunnable_jdk_does_not_hide_valid_runtimes() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let broken = test_jdk(tmp.path(), 8, "jdk1.8.0_202.jdk/Contents/Home");
        std::fs::write(broken.home.join("release"), "JAVA_VERSION=\"1.8.0_202\"\n").unwrap();
        std::fs::write(java_executable(&broken.home), "#!/bin/sh\nexit 126\n").unwrap();
        std::fs::set_permissions(java_executable(&broken.home), std::fs::Permissions::from_mode(0o755)).unwrap();
        let working = test_jdk(tmp.path(), 8, "working8");
        std::fs::write(working.home.join("release"), "JAVA_VERSION=\"1.8.0_372\"\n").unwrap();
        let server = test_jdk(tmp.path(), 25, "jdk25");
        let installed = [broken.clone(), working.clone(), server.clone()];
        for project in [None, Some(&broken)] {
            for explicit in [None, Some(&server)] {
                let mut cfg: LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
                configure_jdtls(&mut cfg, tmp.path(), tmp.path(), &installed, project, explicit, 25, &[], None);
                assert_eq!(cfg.launch_error, None);
                assert_eq!(cfg.env["JAVA_HOME"], server.home.to_string_lossy());
                let options = serde_json::to_value(cfg.initialization_options.unwrap()).unwrap();
                let runtimes = options["settings"]["java"]["configuration"]["runtimes"].as_array().unwrap();
                assert_eq!(runtimes[0]["path"], json!(working.home));
                assert!(!runtimes.iter().any(|r| r["path"] == json!(broken.home)));
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn unusable_server_jdks_are_skipped_or_reported_without_losing_the_selected_path() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let server = test_jdk(tmp.path(), 25, "good25");
        for failure in ["exit126", "not-executable", "missing-javac", "jre", "timeout"] {
            let bad = test_jdk(tmp.path(), 25, failure);
            let java = java_executable(&bad.home);
            match failure {
                "exit126" => std::fs::write(&java, "#!/bin/sh\nexit 126\n").unwrap(),
                "not-executable" => std::fs::set_permissions(&java, std::fs::Permissions::from_mode(0o644)).unwrap(),
                "missing-javac" => std::fs::remove_file(bad.home.join("bin/javac")).unwrap(),
                "jre" => std::fs::write(bad.home.join("release"), "JAVA_VERSION=\"25\"\nIMAGE_TYPE=\"JRE\"\n").unwrap(),
                "timeout" => std::fs::write(&java, "#!/bin/sh\nexec /bin/sleep 30\n").unwrap(),
                _ => unreachable!(),
            }
            let installed = [bad.clone(), server.clone()];
            assert_eq!(jdtls_runtime(&installed, 25), Some(&server), "{failure}");
            assert_eq!(runtimes(&installed)[0]["path"], json!(server.home), "{failure}");
            for env_override in [false, true] {
                let mut cfg: LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
                if env_override {
                    cfg.env.insert("JAVA_HOME".into(), bad.home.to_string_lossy().into_owned());
                }
                configure_jdtls(&mut cfg, tmp.path(), tmp.path(), &installed, None, Some(&bad), 25, &[], None);
                let error = cfg.launch_error.unwrap();
                assert!(error.contains(bad.home.to_string_lossy().as_ref()), "{error}");
                assert!(!error.contains(server.home.to_string_lossy().as_ref()), "{error}");
            }
            write_test_java(&bad.home);
            if matches!(failure, "exit126" | "not-executable" | "timeout") {
                assert!(java_runs(&java), "a replaced or repaired executable is probed again");
            }
        }
        let mut cfg: LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
        cfg.launch_error = Some("invalid selected JDK /outside/scan".into());
        configure_jdtls(&mut cfg, tmp.path(), tmp.path(), &[], None, None, 25, &[], None);
        assert_eq!(cfg.launch_error.as_deref(), Some("invalid selected JDK /outside/scan"));
    }

    #[cfg(unix)]
    #[test]
    fn a_java_that_ran_is_not_probed_again_while_unchanged() {
        let tmp = tempfile::tempdir().unwrap();
        let jdk = test_jdk(tmp.path(), 25, "busy25");
        let java = java_executable(&jdk.home);
        let busy = tmp.path().join("busy");
        let probes = tmp.path().join("probes");
        // Times out once `busy` exists, as `java -version` can on a loaded machine.
        std::fs::write(
            &java,
            format!(
                "#!/bin/sh\necho >> '{}'\n[ -f '{}' ] && exec /bin/sleep 30\nexit 0\n",
                probes.display(),
                busy.display()
            ),
        )
        .unwrap();
        assert!(java_runs(&java));
        std::fs::write(&busy, "").unwrap();
        let long_ago = Instant::now().checked_sub(RESCAN_AFTER * 2).unwrap();
        JAVA_PROBES.lock().unwrap().get_mut(&java).unwrap().at = long_ago;
        assert!(java_runs(&java), "a JDK that ran stays usable");
        assert!(java_execution_error(&java).is_none());
        assert_eq!(std::fs::read_to_string(&probes).unwrap().lines().count(), 1, "probed once");
    }

    #[cfg(unix)]
    #[test]
    fn a_jdk_8_slow_on_its_first_run_stays_the_java_8_runtime() {
        let tmp = tempfile::tempdir().unwrap();
        let jdk8 = test_jdk(tmp.path(), 8, "rosetta8");
        let jdk25 = test_jdk(tmp.path(), 25, "native25");
        // Longer than the 5 seconds a first run under Rosetta used to be allowed.
        std::fs::write(
            java_executable(&jdk8.home),
            "#!/bin/sh
/bin/sleep 6
echo 'openjdk version 1.8'
",
        )
        .unwrap();
        let rt = runtimes(&[jdk8.clone(), jdk25.clone()]);
        assert_eq!(rt[0], json!({ "name": "JavaSE-1.8", "path": jdk8.home }));
        assert_eq!(rt[1]["name"], "JavaSE-25");
    }

    #[cfg(unix)]
    #[test]
    fn slow_java_probe_does_not_hold_the_cache_lock() {
        let tmp = tempfile::tempdir().unwrap();
        let jdk = test_jdk(tmp.path(), 25, "slow25");
        let ready = tmp.path().join("ready");
        std::fs::write(
            java_executable(&jdk.home),
            format!("#!/bin/sh\ntouch '{}'\nexec /bin/sleep 2\n", ready.display()),
        )
        .unwrap();
        std::thread::scope(|scope| {
            let probe = scope.spawn(|| java_runs(&java_executable(&jdk.home)));
            let started = Instant::now();
            while !ready.exists() && started.elapsed() < Duration::from_secs(5) {
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(ready.exists(), "the probe must start");
            assert!(
                JAVA_PROBES.try_lock().is_ok(),
                "a running java -version must not lock out cached or unrelated probes"
            );
            assert!(probe.join().unwrap());
        });
    }

    #[cfg(unix)]
    #[test]
    fn only_excluded_jdks_change_the_generated_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let project = test_jdk(tmp.path(), 8, "project8");
        let server = test_jdk(tmp.path(), 25, "server25");
        let other_server = test_jdk(tmp.path(), 26, "server26");
        let workspace = |jdks: &[Jdk], server: &Jdk, custom: bool| {
            let mut cfg: LanguageServerConfig = toml::from_str("name = 'jdtls'\ncommand = 'jdtls'").unwrap();
            if custom {
                cfg.args.extend(["-data".into(), "/own/workspace".into()]);
            }
            configure_jdtls(&mut cfg, tmp.path(), tmp.path(), jdks, Some(&project), Some(server), 25, &[], None);
            cfg.args.windows(2).find(|a| a[0] == "-data").unwrap()[1].clone()
        };
        let installed = [project.clone(), server.clone()];
        let before = workspace(&installed, &server, false);
        let original = tmp.path().join("lsp/jdtls").join(path_key(tmp.path()));
        assert_eq!(before, original.to_string_lossy(), "working JDKs retain the pre-existing workspace");
        assert_eq!(before, workspace(&[], &other_server, false), "installing or removing working JDKs keeps the path");
        std::fs::write(java_executable(&project.home), "#!/bin/sh\nexit 126\n").unwrap();
        let after = workspace(&installed, &server, false);
        assert_ne!(before, after, "the workspace holding the now-invalid JDK must not be reused");
        assert_eq!(after, workspace(&installed, &server, false));
        assert_eq!(after, workspace(std::slice::from_ref(&other_server), &other_server, false));
        assert_eq!(after, workspace(&[server.clone(), project.clone(), project.clone()], &server, false));
        assert_eq!(workspace(&installed, &server, true), "/own/workspace");
        write_test_java(&project.home);
        assert_eq!(before, workspace(&installed, &server, false), "repairing the JDK restores the original path");
    }

    #[test]
    fn jdtls_workspace_and_runtimes() {
        let fixtures = tempfile::tempdir().unwrap();
        if cfg!(windows) {
            return; // Unix paths and shells
        }
        let mut cfg: LanguageServerConfig = toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap();
        let jdks = [
            test_jdk(fixtures.path(), 25, "/jdk25"),
            test_jdk(fixtures.path(), 21, "/jdk21a"),
            test_jdk(fixtures.path(), 21, "/jdk21b"),
            test_jdk(fixtures.path(), 8, "/jdk8"),
        ];
        let bundles = [PathBuf::from("/tools/java-debug/bin/com.microsoft.java.debug.plugin.jar")];
        configure_jdtls(
            &mut cfg,
            Path::new("/p/demo"),
            Path::new("/data"),
            &jdks,
            None,
            None,
            JDTLS_MIN_JAVA,
            &bundles,
            None,
        );
        let defaults: Vec<String> = crate::jdtls::DEFAULT_VM_ARGS.iter().map(|a| format!("--jvm-arg={a}")).collect();
        let n = defaults.len();
        assert_eq!(cfg.args[..n], defaults, "our JVM options come first");
        assert_eq!(cfg.args[n], "-data");
        assert!(cfg.args[n + 1].starts_with("/data/lsp/jdtls/"), "{}", cfg.args[n + 1]);
        assert_eq!(cfg.args[n + 2], "--jvm-arg=-Djava.import.generatesMetadataFilesAtProjectRoot=false");
        assert!(
            cfg.args.iter().any(|a| a == "--jvm-arg=-Djdk.util.zip.disableZip64ExtraFieldValidation=true"),
            "jars JDK 25 rejects must still load: {:?}",
            cfg.args
        );
        let opts = serde_json::to_value(cfg.initialization_options.clone().unwrap()).unwrap();
        let rt = &opts["settings"]["java"]["configuration"]["runtimes"];
        assert_eq!(rt[0], json!({ "name": "JavaSE-1.8", "path": jdks[3].home }));
        assert_eq!(rt[1], json!({ "name": "JavaSE-21", "path": jdks[1].home }));
        assert_eq!(rt[2], json!({ "name": "JavaSE-25", "path": jdks[0].home, "default": true }));
        assert_eq!(opts["bundles"], json!(["/tools/java-debug/bin/com.microsoft.java.debug.plugin.jar"]));
        assert_eq!(cfg.env["JAVA_HOME"], jdks[0].home.to_string_lossy(), "first JDK new enough to run jdtls");
        assert_eq!(cfg.launch_error, None);

        // Deterministic (reconfigure compares configs) and idempotent.
        let before = cfg.clone();
        configure_jdtls(
            &mut cfg,
            Path::new("/p/demo"),
            Path::new("/data"),
            &jdks,
            None,
            None,
            JDTLS_MIN_JAVA,
            &bundles,
            None,
        );
        assert_eq!(cfg, before);

        // The project JDK is the default runtime, and runs the server when new enough.
        let project = test_jdk(fixtures.path(), 21, "/jdk21b");
        let mut cfg: LanguageServerConfig = toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap();
        configure_jdtls(
            &mut cfg,
            Path::new("/p"),
            Path::new("/data"),
            &jdks,
            Some(&project),
            None,
            JDTLS_MIN_JAVA,
            &[],
            None,
        );
        let opts = serde_json::to_value(cfg.initialization_options.clone().unwrap()).unwrap();
        let rt = &opts["settings"]["java"]["configuration"]["runtimes"];
        assert_eq!(rt[1], json!({ "name": "JavaSE-21", "path": project.home, "default": true }));
        assert_eq!(cfg.env["JAVA_HOME"], project.home.to_string_lossy());

        let mut other: LanguageServerConfig = toml::from_str("name = \"pyright\"\ncommand = \"x\"").unwrap();
        configure_jdtls(
            &mut other,
            Path::new("/p"),
            Path::new("/data"),
            &jdks,
            None,
            None,
            JDTLS_MIN_JAVA,
            &bundles,
            None,
        );
        assert!(other.args.is_empty() && other.initialization_options.is_none());
    }

    #[test]
    fn jdtls_proxy_properties_respect_exact_user_overrides() {
        use ide_core::proxy_settings::{ProxyMode, ProxySettings};
        let proxy =
            ProxySettings { mode: ProxyMode::Manual, host: "ide.proxy".into(), port: 3128, ..Default::default() };
        for (user_arg, overridden) in [
            ("--jvm-arg=-Dhttp.proxyHost=user.proxy", true),
            ("--jvm-arg=-Dhttp.proxyHost", true),
            ("--jvm-arg=-Dhttp.proxyHostSuffix=unrelated", false),
            ("--jvm-arg=-Dother=-Dhttp.proxyHost", false),
            ("/workspace/-Dhttp.proxyHost", false),
        ] {
            let mut forms = vec![vec![user_arg.to_owned()]];
            if let Some(value) = user_arg.strip_prefix("--jvm-arg=") {
                forms.push(vec!["--jvm-arg".into(), value.into()]);
            }
            for mut args in forms {
                let user_args = args.clone();
                add_jdtls_proxy_args(&mut args, &proxy);
                assert_eq!(args[..user_args.len()], user_args);
                assert_eq!(args.contains(&"--jvm-arg=-Dhttp.proxyHost=ide.proxy".into()), !overridden, "{user_arg}");
                assert!(args.contains(&"--jvm-arg=-Dhttps.proxyHost=ide.proxy".into()));
                let before = args.clone();
                add_jdtls_proxy_args(&mut args, &proxy);
                assert_eq!(args, before, "idempotent: {user_arg}");
            }
        }
    }

    #[test]
    fn a_jar_jdk_25_rejects_loads_and_the_users_value_wins() {
        // aspectjweaver 1.8.10 carries a ZIP64 extra field size 25 refuses to read; on the
        // JVM that runs jdtls that is a build path error in every project using it.
        let mut args = Vec::new();
        set_jvm_property(&mut args, ZIP64_LENIENCY);
        assert_eq!(args, ["--jvm-arg=-Djdk.util.zip.disableZip64ExtraFieldValidation=true"]);
        set_jvm_property(&mut args, ZIP64_LENIENCY);
        assert_eq!(args.len(), 1, "added once");
        for user in [
            "--jvm-arg=-Djdk.util.zip.disableZip64ExtraFieldValidation=false".to_owned(),
            "--jvm-arg=-Djdk.util.zip.disableZip64ExtraFieldValidation".to_owned(),
        ] {
            let mut own = vec![user.clone()];
            set_jvm_property(&mut own, ZIP64_LENIENCY);
            assert_eq!(own, [user], "the user decides");
        }
    }

    #[test]
    fn jdtls_lombok_agent() {
        let jdtls = || -> LanguageServerConfig { toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap() };
        let jar = Path::new("/m2/lombok-1.18.48.jar");
        let mut cfg = jdtls();
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &[], None, None, JDTLS_MIN_JAVA, &[], Some(jar));
        let agent = format!("--jvm-arg=-javaagent:{}", jar.to_string_lossy());
        assert!(cfg.args.contains(&agent), "{:?}", cfg.args);
        let mut plain = jdtls();
        configure_jdtls(&mut plain, Path::new("/p"), Path::new("/data"), &[], None, None, JDTLS_MIN_JAVA, &[], None);
        let data = |c: &LanguageServerConfig| c.args[c.args.iter().position(|a| a == "-data").unwrap() + 1].clone();
        assert_ne!(data(&cfg), data(&plain), "a separate workspace, so everything is rebuilt with the agent");
        let patched = Path::new("/managed/lombok-1.18.48-openidea.4.jar");
        let mut fixed = jdtls();
        configure_jdtls(
            &mut fixed,
            Path::new("/p"),
            Path::new("/data"),
            &[],
            None,
            None,
            JDTLS_MIN_JAVA,
            &[],
            Some(patched),
        );
        assert_ne!(data(&cfg), data(&fixed), "the patch must rebuild classes compiled with the official agent");
        let mut previous = jdtls();
        configure_jdtls(
            &mut previous,
            Path::new("/p"),
            Path::new("/data"),
            &[],
            None,
            None,
            JDTLS_MIN_JAVA,
            &[],
            Some(Path::new("/managed/lombok-1.18.48-openidea.3.jar")),
        );
        assert_ne!(
            data(&previous),
            data(&fixed),
            "the new patch must rebuild classes compiled with the previous bundle"
        );
        let before = cfg.clone();
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &[], None, None, JDTLS_MIN_JAVA, &[], Some(jar));
        assert_eq!(cfg, before, "idempotent");

        let mut cfg = jdtls();
        cfg.args.push("--jvm-arg=-javaagent:/own/lombok.jar".into());
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &[], None, None, JDTLS_MIN_JAVA, &[], Some(jar));
        assert!(!cfg.args.contains(&agent), "the user's agent wins");
        let mut own = jdtls();
        own.args.push("--jvm-arg=-javaagent:/own/lombok.jar".into());
        configure_jdtls(&mut own, Path::new("/p"), Path::new("/data"), &[], None, None, JDTLS_MIN_JAVA, &[], None);
        assert_eq!(cfg.args, own.args, "its workspace follows the agent in use");
    }

    #[test]
    fn jdtls_needs_a_new_enough_jdk_to_run() {
        let fixtures = tempfile::tempdir().unwrap();
        let jdtls = || -> LanguageServerConfig { toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap() };
        let old = [test_jdk(fixtures.path(), 17, "/jdk17"), test_jdk(fixtures.path(), 8, "/jdk8")];
        let mut cfg = jdtls();
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &old, None, None, JDTLS_MIN_JAVA, &[], None);
        assert!(!cfg.env.contains_key("JAVA_HOME"));
        let err = cfg.launch_error.unwrap();
        assert!(err.contains("JDK 21 or newer") && err.contains("found JDK 8, 17"), "{err}");
        // The user cannot be sent to JAVA_HOME alone: the language server JDK is a setting.
        assert!(err.contains(SERVER_JDK_SETTING) && !err.contains("point JAVA_HOME at it"), "{err}");

        let mut cfg = jdtls();
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &[], None, None, JDTLS_MIN_JAVA, &[], None);
        assert!(cfg.launch_error.unwrap().contains("no JDK was found"));

        // An explicit JAVA_HOME is the user's call.
        let mut cfg = jdtls();
        cfg.env.insert("JAVA_HOME".into(), "/custom".into());
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &old, None, None, JDTLS_MIN_JAVA, &[], None);
        assert_eq!((cfg.env["JAVA_HOME"].as_str(), cfg.launch_error), ("/custom", None));

        let mixed = [old[0].clone(), test_jdk(fixtures.path(), 21, "/jdk21")];
        assert_eq!(jdtls_runtime(&mixed, 21).unwrap().major, 21);

        // A jdtls whose bundles need 25 doesn't start on 21, and says what it needs.
        let mut cfg = jdtls();
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &mixed, None, None, 25, &[], None);
        let err = cfg.launch_error.unwrap();
        assert!(err.contains("JDK 25 or newer") && err.contains("found JDK 17, 21"), "{err}");
        assert!(err.contains("Download JDK 25"), "offers the download: {err}");
    }

    #[test]
    fn issue_49_jdtls_needs_25_with_8_17_21_installed() {
        let fixtures = tempfile::tempdir().unwrap();
        let jdtls = || -> LanguageServerConfig { toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap() };
        let installed = [
            test_jdk(fixtures.path(), 21, "/jdk21"),
            test_jdk(fixtures.path(), 17, "/jdk17"),
            test_jdk(fixtures.path(), 8, "/jdk8"),
        ];
        let mut cfg = jdtls();
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &installed, None, None, 25, &[], None);
        let err = cfg.launch_error.unwrap();
        assert!(err.starts_with("jdtls needs JDK 25 or newer to run (found JDK 8, 17, 21)"), "{err}");
        assert!(err.contains("Download JDK 25"), "{err}");

        // Once a JDK 25 has been downloaded, Auto runs jdtls on it.
        let temurin = test_jdk(fixtures.path(), 25, "/tools/jdks/temurin-25");
        let downloaded = [installed.as_slice(), std::slice::from_ref(&temurin)].concat();
        let mut cfg = jdtls();
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &downloaded, None, None, 25, &[], None);
        assert_eq!(cfg.launch_error, None);
        assert_eq!(cfg.env["JAVA_HOME"], temurin.home.to_string_lossy());
    }

    #[test]
    fn issue_2227_a_project_java_home_too_old_for_the_server_is_replaced() {
        // A project's JAVA_HOME (JDK 8 for compilation) must not run jdtls when
        // the chosen server_jdk — or any usable JDK — is new enough.
        let fixtures = tempfile::tempdir().unwrap();
        let jdtls = || -> LanguageServerConfig { toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap() };
        let project = test_jdk(fixtures.path(), 8, "/jdk8");
        let server = test_jdk(fixtures.path(), 25, "/jdk25");

        // The chosen server JDK overrides the project's JAVA_HOME.
        let mut cfg = jdtls();
        cfg.env.insert("JAVA_HOME".into(), project.home.to_string_lossy().into_owned());
        configure_jdtls(
            &mut cfg,
            Path::new("/p"),
            Path::new("/data"),
            std::slice::from_ref(&project),
            None,
            Some(&server),
            25,
            &[],
            None,
        );
        assert_eq!(cfg.launch_error, None);
        assert_eq!(cfg.env["JAVA_HOME"], server.home.to_string_lossy());

        // Auto picks any usable installed JDK over the stale JAVA_HOME.
        let mut cfg = jdtls();
        cfg.env.insert("JAVA_HOME".into(), project.home.to_string_lossy().into_owned());
        let installed = [project.clone(), server.clone()];
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &installed, None, None, 25, &[], None);
        assert_eq!(cfg.launch_error, None);
        assert_eq!(cfg.env["JAVA_HOME"], server.home.to_string_lossy());

        // A JAVA_HOME new enough for the server stays.
        let mut cfg = jdtls();
        cfg.env.insert("JAVA_HOME".into(), server.home.to_string_lossy().into_owned());
        configure_jdtls(&mut cfg, Path::new("/p"), Path::new("/data"), &installed, None, None, 25, &[], None);
        assert_eq!(cfg.launch_error, None);
        assert_eq!(cfg.env["JAVA_HOME"], server.home.to_string_lossy());

        // Nothing usable to replace it with: the too-old JAVA_HOME loses to the
        // same missing-runtime error a missing JAVA_HOME gives.
        let mut cfg = jdtls();
        cfg.env.insert("JAVA_HOME".into(), project.home.to_string_lossy().into_owned());
        configure_jdtls(
            &mut cfg,
            Path::new("/p"),
            Path::new("/data"),
            std::slice::from_ref(&project),
            None,
            None,
            25,
            &[],
            None,
        );
        assert!(cfg.launch_error.unwrap().contains("JDK 25 or newer"), "auto must say what to install");
    }

    #[test]
    fn missing_jdk_for_the_project_release() {
        let jdks = [Jdk { major: 17, home: PathBuf::from("/jdk17") }, Jdk { major: 8, home: PathBuf::from("/jdk8") }];
        assert_eq!(missing_jdk_message(&jdks, Some(17)), None);
        assert_eq!(missing_jdk_message(&jdks, Some(11)), None);
        assert_eq!(missing_jdk_message(&jdks, None), None);
        let msg = missing_jdk_message(&jdks, Some(21)).unwrap();
        assert!(msg.contains("needs JDK 21 or newer (found JDK 8, 17)") && msg.contains("Download JDK 21"), "{msg}");
        assert!(missing_jdk_message(&[], Some(8)).unwrap().contains("no JDK was found"));
    }

    #[test]
    fn downloaded_jdks_are_found() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("jdks/temurin-25.0.1");
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::write(home.join("release"), "JAVA_VERSION=\"25.0.1\"\n").unwrap();
        std::fs::write(home.join("bin").join(crate::exe("java")), "").unwrap();
        // macOS bundles: <dir>/Contents/Home
        let bundle = tmp.path().join("jdks/temurin-21.0.5/Contents/Home");
        std::fs::create_dir_all(bundle.join("bin")).unwrap();
        std::fs::write(bundle.join("release"), "JAVA_VERSION=\"21.0.5\"\n").unwrap();
        std::fs::write(bundle.join("bin").join(crate::exe("java")), "").unwrap();
        add_jdk_root(&tmp.path().join("jdks"));
        let found = rescan_jdks();
        let home = ide_core::canonicalize(&home).unwrap();
        let bundle = ide_core::canonicalize(&bundle).unwrap();
        assert!(found.iter().any(|j| j.home == home && j.major == 25), "{found:?}");
        assert!(found.iter().any(|j| j.home == bundle && j.major == 21), "{found:?}");
        assert!(is_downloaded(&home) && !is_downloaded(Path::new("/elsewhere")));
    }

    #[test]
    fn jdks_beside_the_one_set_up_are_found() {
        let tmp = tempfile::tempdir().unwrap();
        let jdk = |home: &str, version: &str| {
            let home = tmp.path().join(home);
            std::fs::create_dir_all(home.join("bin")).unwrap();
            std::fs::write(home.join("release"), format!("JAVA_VERSION=\"{version}\"\n")).unwrap();
            for tool in ["java", "javac"] {
                std::fs::write(home.join("bin").join(crate::exe(tool)), "").unwrap();
            }
            home
        };
        let versions = |home: PathBuf| {
            let mut found: Vec<u32> = jdk_homes_beside(&[home]).iter().filter_map(|h| Some(jdk_at(h)?.major)).collect();
            found.sort_unstable();
            found.dedup();
            found
        };
        let java_home = jdk("tools/jdk-24.0.2", "24.0.2");
        jdk("tools/jdk1.8.0_491", "1.8.0_491");
        std::fs::create_dir_all(tmp.path().join("tools/maven/bin")).unwrap();
        // The runtime a program brings is no JDK to build with.
        let runtime = jdk("tools/database", "25");
        std::fs::remove_file(runtime.join("bin").join(crate::exe("javac"))).unwrap();
        assert_eq!(versions(java_home), [8, 24]);
        // macOS bundles lie side by side, not their `Contents/Home`.
        let bundle = jdk("bundles/jdk-21.jdk/Contents/Home", "21");
        jdk("bundles/jdk-17.jdk/Contents/Home", "17");
        assert_eq!(versions(bundle), [17, 21]);
        // A home that is no JDK (`JAVA_HOME=/usr`): the folders beside it aren't searched.
        assert!(versions(tmp.path().join("tools/maven")).is_empty());
    }

    #[test]
    fn jdks_added_by_hand_are_listed_until_removed() {
        let tmp = tempfile::tempdir().unwrap();
        // A macOS bundle picked as its folder: listed by its `Contents/Home`.
        let bundle = tmp.path().join("odd place/my-jdk.jdk");
        let home = bundle.join("Contents/Home");
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::write(home.join("release"), "JAVA_VERSION=\"17.0.9\"\nIMPLEMENTOR=\"Acme\"\n").unwrap();
        std::fs::write(home.join("bin").join(crate::exe("java")), "").unwrap();
        let home = ide_core::canonicalize(&home).unwrap();
        set_added_jdks([bundle.clone()]);
        assert!(installed_jdks().iter().any(|j| j.home == home && j.major == 17));
        assert!(is_added(&home));
        let sdk = crate::jdk_sdk(&jdk_at(&bundle).unwrap());
        assert_eq!((sdk.name.as_str(), sdk.source.as_str()), ("Acme 17.0.9", "added"));
        set_added_jdks(Vec::new());
        assert!(!installed_jdks().iter().any(|j| j.home == home));
        assert!(!is_added(&home));
    }

    #[test]
    fn jdtls_runs_on_the_chosen_server_jdk() {
        let fixtures = tempfile::tempdir().unwrap();
        let jdtls = || -> LanguageServerConfig { toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap() };
        let jdk = |major: u32, home: &str| test_jdk(fixtures.path(), major, home);
        let installed = [jdk(25, "/jdk25"), jdk(21, "/jdk21"), jdk(17, "/jdk17")];
        let project = jdk(17, "/jdk17");
        let run = |server: Option<&Jdk>, min_java: u32| {
            let mut cfg = jdtls();
            configure_jdtls(
                &mut cfg,
                Path::new("/p"),
                Path::new("/data"),
                &installed,
                Some(&project),
                server,
                min_java,
                &[],
                None,
            );
            cfg
        };

        // Project on JDK 17, server on the chosen 21: each keeps its own JDK.
        let cfg = run(Some(&jdk(21, "/jdk21")), JDTLS_MIN_JAVA);
        assert_eq!(
            (cfg.env["JAVA_HOME"].clone(), cfg.launch_error),
            (jdk(21, "/jdk21").home.to_string_lossy().into_owned(), None)
        );
        let opts = serde_json::to_value(cfg.initialization_options.unwrap()).unwrap();
        let rt = &opts["settings"]["java"]["configuration"]["runtimes"];
        assert_eq!(
            rt[0],
            json!({ "name": "JavaSE-17", "path": project.home, "default": true }),
            "still compiles on 17"
        );

        // Not set: the first installed JDK new enough, as before.
        assert_eq!(run(None, JDTLS_MIN_JAVA).env["JAVA_HOME"], jdk(25, "/jdk25").home.to_string_lossy());

        // A chosen JDK outside the scanned locations.
        let own = jdk(25, "/opt/own-jdk");
        let cfg = run(Some(&own), 25);
        assert_eq!(cfg.env["JAVA_HOME"], own.home.to_string_lossy());

        // Too old for this jdtls: the user's choice is not overridden, it is explained.
        let old = jdk(21, "/jdk21");
        let cfg = run(Some(&old), 25);
        assert!(!cfg.env.contains_key("JAVA_HOME"));
        let err = cfg.launch_error.unwrap();
        // The message embeds jdk.home as written to disk, so match that instead of the
        // "/jdk21" literal: its separators are platform-native since test_jdk
        // materializes real directories.
        assert!(err.contains(old.home.to_string_lossy().as_ref()) && err.contains("JDK 25 or newer"), "{err}");
        assert!(err.contains(SERVER_JDK_SETTING), "both messages point at the same setting: {err}");
    }

    #[test]
    fn bundle_manifests_give_the_java_jdtls_needs() {
        let ee = |m: &str| manifest_min_java(m);
        assert_eq!(ee("Bundle-RequiredExecutionEnvironment: JavaSE-25\n"), Some(25));
        assert_eq!(ee("Bundle-RequiredExecutionEnvironment: JavaSE-17, JavaSE-1.8\n"), Some(8));
        // The capability wins, also when folded over continuation lines.
        let folded = "Require-Capability: osgi.service;filter:=\"(x=1)\",osgi.ee;filter:=\"(&(osgi.ee=Ja\r\n \
                      vaSE)(version=21))\"\r\nBundle-RequiredExecutionEnvironment: JavaSE-17\r\n";
        assert_eq!(ee(folded), Some(21));
        assert_eq!(ee("Bundle-Name: x\n"), None);

        let home = tempfile::tempdir().unwrap();
        let plugins = home.path().join("plugins");
        std::fs::create_dir(&plugins).unwrap();
        let jar = |name: &str, manifest: &str| {
            let mut zip = zip::ZipWriter::new(std::fs::File::create(plugins.join(name)).unwrap());
            let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            zip.start_file("META-INF/MANIFEST.MF", opts).unwrap();
            std::io::Write::write_all(&mut zip, manifest.as_bytes()).unwrap();
            zip.finish().unwrap();
        };
        jar(
            "org.eclipse.jdt.ls.core_1.63.0.jar",
            "Require-Capability: osgi.ee;filter:=\"(&(osgi.ee=JavaSE)(version=21))\"\n",
        );
        jar("org.eclipse.core.filesystem_1.12.0.jar", "Bundle-RequiredExecutionEnvironment: JavaSE-25\n");
        jar("plain.jar", "Manifest-Version: 1.0\n");
        std::fs::write(plugins.join("notes.txt"), "not a jar").unwrap();
        assert_eq!(bundles_min_java(home.path()), Some(25));
        assert_eq!(bundles_min_java(&home.path().join("missing")), None);
    }

    #[test]
    fn picks_the_jdk_matching_the_project() {
        let jdks = [
            Jdk { major: 25, home: PathBuf::from("/jdk25") },
            Jdk { major: 21, home: PathBuf::from("/jdk21") },
            Jdk { major: 17, home: PathBuf::from("/jdk17") },
        ];
        assert_eq!(pick_jdk(&jdks, Some(21)).unwrap().major, 21);
        assert_eq!(pick_jdk(&jdks, Some(19)).unwrap().major, 21, "oldest newer one");
        assert_eq!(pick_jdk(&jdks, Some(26)).unwrap().major, 25, "newest as last resort");
        assert_eq!(pick_jdk(&jdks, None).unwrap().major, 25);
        assert!(pick_jdk(&[], Some(21)).is_none());
        assert_eq!(java_executable(Path::new("/jdk21")), Path::new("/jdk21/bin").join(crate::exe("java")));
    }

    #[test]
    fn project_java_version_inherits_from_the_parent_build() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(
            root.join("pom.xml"),
            "<project><artifactId>shop-parent</artifactId><properties><maven.compiler.source>17</maven.compiler.source></properties></project>",
        )
        .unwrap();
        let module = root.join("shop-web");
        std::fs::create_dir(&module).unwrap();
        std::fs::write(
            module.join("pom.xml"),
            "<project><parent><artifactId>shop-parent</artifactId></parent><artifactId>shop-web</artifactId></project>",
        )
        .unwrap();
        assert_eq!(project_java_version(&module), Some(17));

        // A parent from elsewhere (spring-boot-starter-parent) is not the pom one folder up.
        std::fs::write(
            module.join("pom.xml"),
            "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent></project>",
        )
        .unwrap();
        assert_eq!(project_java_version(&module), None);

        // Nor when the pom above has that same parent itself, or the module asks for the repository's.
        let above = std::fs::read_to_string(root.join("pom.xml")).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            above.replacen(
                "<project>",
                "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent>",
                1,
            ),
        )
        .unwrap();
        assert_eq!(project_java_version(&module), None);
        std::fs::write(
            module.join("pom.xml"),
            "<project><parent><artifactId>shop-parent</artifactId><relativePath/></parent></project>",
        )
        .unwrap();
        assert_eq!(project_java_version(&module), None);

        // `relativePath` says where the parent is; poms naming each other end the search.
        let nested = root.join("services/api");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(
            nested.join("pom.xml"),
            "<project><parent><artifactId>shop-parent</artifactId><relativePath>../../pom.xml</relativePath></parent></project>",
        )
        .unwrap();
        assert_eq!(project_java_version(&nested), Some(17));
        let (a, b) = (root.join("a"), root.join("b"));
        for (dir, id, parent) in [(&a, "a", "b"), (&b, "b", "a")] {
            std::fs::create_dir(dir).unwrap();
            std::fs::write(
                dir.join("pom.xml"),
                format!("<project><parent><artifactId>{parent}</artifactId><relativePath>../{parent}</relativePath></parent><artifactId>{id}</artifactId></project>"),
            )
            .unwrap();
        }
        assert_eq!(project_java_version(&a), None);

        // A module that sets its own version keeps it.
        std::fs::write(
            module.join("pom.xml"),
            "<project><parent><artifactId>shop-parent</artifactId></parent><properties><java.version>21</java.version></properties></project>",
        )
        .unwrap();
        assert_eq!(project_java_version(&module), Some(21));

        // A Gradle subproject takes the toolchain of the build above it.
        let gradle = tmp.path().join("gradle");
        let app = gradle.join("app");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(gradle.join("settings.gradle.kts"), "include(\"app\")").unwrap();
        std::fs::write(
            gradle.join("build.gradle.kts"),
            "java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }",
        )
        .unwrap();
        std::fs::write(app.join("build.gradle.kts"), "plugins { java }").unwrap();
        assert_eq!(project_java_version(&app), Some(21));
    }

    #[test]
    fn project_java_version_reads_the_named_parent_pom() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let module = root.join("app");
        std::fs::create_dir(&module).unwrap();
        std::fs::write(
            module.join("pom.xml"),
            "<project><parent><artifactId>base</artifactId><relativePath>../parent.xml</relativePath></parent></project>",
        )
        .unwrap();
        std::fs::write(
            root.join("parent.xml"),
            "<project><artifactId>base</artifactId><properties><java.version>17</java.version></properties></project>",
        )
        .unwrap();
        std::fs::write(
            root.join("pom.xml"),
            "<project><properties><java.version>8</java.version></properties></project>",
        )
        .unwrap();
        assert_eq!(project_java_version(&module), Some(17));
    }

    #[test]
    fn project_java_version_ignores_commented_out_pom_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let module = tmp.path().join("app");
        std::fs::create_dir(&module).unwrap();
        let pom = module.join("pom.xml");
        std::fs::write(
            &pom,
            "<project><!-- <release>8</release> -->
              <properties><maven.compiler.release>21</maven.compiler.release></properties></project>",
        )
        .unwrap();
        assert_eq!(project_java_version(&module), Some(21));

        std::fs::write(
            tmp.path().join("pom.xml"),
            "<project><!-- <artifactId>old</artifactId> --><artifactId>base</artifactId>
              <properties><java.version>17</java.version></properties></project>",
        )
        .unwrap();
        std::fs::write(
            &pom,
            "<project><parent><artifactId>base</artifactId><!-- <relativePath/> --></parent>
              <artifactId>app</artifactId></project>",
        )
        .unwrap();
        assert_eq!(project_java_version(&module), Some(17));
    }

    #[test]
    fn project_java_versions() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        assert_eq!(project_java_version(dir), None);
        std::fs::write(dir.join("pom.xml"), "<properties>\n<java.version>21</java.version>\n</properties>").unwrap();
        assert_eq!(project_java_version(dir), Some(21));
        std::fs::write(dir.join("pom.xml"), "<maven.compiler.source>1.8</maven.compiler.source>").unwrap();
        assert_eq!(project_java_version(dir), Some(8));
        // The compiler plugin's level, then `maven.compiler.*`; `java.version` reaches the compiler
        // only through a parent such as spring-boot-starter-parent.
        let compiler = "<plugin><artifactId>maven-compiler-plugin</artifactId><configuration><release>21</release></configuration></plugin>";
        for (pom, version) in [
            (
                format!(
                    "<properties><java.version>17</java.version></properties><build><plugins>{compiler}</plugins></build>"
                ),
                21,
            ),
            ("<java.version>17</java.version><maven.compiler.release>21</maven.compiler.release>".to_owned(), 21),
            ("<java.version>17</java.version><maven.compiler.source>11</maven.compiler.source>".to_owned(), 11),
        ] {
            std::fs::write(dir.join("pom.xml"), &pom).unwrap();
            assert_eq!(project_java_version(dir), Some(version), "{pom}");
        }
        std::fs::remove_file(dir.join("pom.xml")).unwrap();
        std::fs::write(
            dir.join("build.gradle.kts"),
            "java {\n  toolchain {\n    languageVersion = JavaLanguageVersion.of(17)\n  }\n}",
        )
        .unwrap();
        assert_eq!(project_java_version(dir), Some(17));
        std::fs::write(dir.join("build.gradle.kts"), "java { sourceCompatibility = JavaVersion.VERSION_11 }").unwrap();
        assert_eq!(project_java_version(dir), Some(11));
        std::fs::write(dir.join("build.gradle.kts"), "sourceCompatibility = '1.8'").unwrap();
        assert_eq!(project_java_version(dir), Some(8));
        for (script, version) in [
            ("kotlin { jvmToolchain(21) }", Some(21)),
            ("kotlin { jvmToolchain(17) }", Some(17)),
            ("kotlin { jvmToolchain(projectVersion) }", None),
        ] {
            std::fs::write(dir.join("build.gradle.kts"), script).unwrap();
            assert_eq!(project_java_version(dir), version);
        }
    }

    #[test]
    fn project_java_version_ignores_commented_out_gradle_settings() {
        for (file, script, version) in [
            ("build.gradle", "// sourceCompatibility = 8\nsourceCompatibility = '17'", Some(17)),
            (
                "build.gradle.kts",
                "/* java { toolchain { languageVersion.set(JavaLanguageVersion.of(11)) } } */\nkotlin { jvmToolchain(21) }",
                Some(21),
            ),
            ("build.gradle.kts", "// kotlin { jvmToolchain(17) }", None),
            ("build.gradle", "def url = 'https://example.org'; targetCompatibility = '1.8'", Some(8)),
        ] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join(file), script).unwrap();
            assert_eq!(project_java_version(dir.path()), version, "{script}");
        }
    }

    #[test]
    fn java_version_after_a_gradle_property_read() {
        let dir = tempfile::tempdir().unwrap();
        let script = "val previous = java.sourceCompatibility\njava { sourceCompatibility = JavaVersion.VERSION_17 }";
        std::fs::write(dir.path().join("build.gradle.kts"), script).unwrap();
        assert_eq!(project_java_version(dir.path()), Some(17));
    }

    #[test]
    fn project_java_version_stops_at_gradle_statement_boundaries() {
        for (file, script, version) in [
            ("build.gradle", "java { sourceCompatibility = JavaVersion.VERSION_11; }", 11),
            ("build.gradle", "java { targetCompatibility = '1.8'}", 8),
            ("build.gradle", "java { sourceCompatibility =\n    JavaVersion.VERSION_17\n}", 17),
            ("build.gradle.kts", "java { targetCompatibility =\r\n    JavaVersion.VERSION_1_8\r\n}", 8),
            ("build.gradle.kts", "java { sourceCompatibility = JavaVersion.VERSION_17}", 17),
        ] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join(file), script).unwrap();
            assert_eq!(project_java_version(dir.path()), Some(version), "{script}");
        }
    }
}

/// The same jar supplies the JDT command and the private Maven output redirector.
pub fn kotlin_bridge_bundle(data_dir: &Path) -> Option<PathBuf> {
    let extension = data_dir.join("kotlin-bridge-1.0.0.jar");
    let bytes = include_bytes!("../../../java/kotlin-bridge/openidea-kotlin-bridge.jar");
    if std::fs::read(&extension).is_ok_and(|old| old == bytes) {
        return Some(extension);
    }
    let temporary = data_dir.join(format!(
        "kotlin-bridge-{}-{}.tmp",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos()
    ));
    let result = std::fs::create_dir_all(data_dir)
        .and_then(|_| std::fs::write(&temporary, bytes))
        .and_then(|_| std::fs::rename(&temporary, &extension));
    if let Err(error) = result {
        let _ = std::fs::remove_file(temporary);
        tracing::warn!("Kotlin bridge extension unavailable: {error}");
        return std::fs::read(&extension).is_ok_and(|old| old == bytes).then_some(extension);
    }
    Some(extension)
}

#[cfg(test)]
mod kotlin_bridge_bundle_tests {
    #[test]
    fn embeds_both_runtime_targets_and_repairs_a_damaged_installation() {
        let directory = tempfile::tempdir().unwrap();
        let path = super::kotlin_bridge_bundle(directory.path()).unwrap();
        let expected = std::fs::read(&path).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(&expected)).unwrap();
        for (class, major) in [("KotlinLibraries", 65), ("IsolatedOutput", 52)] {
            use std::io::Read;
            let mut bytes = Vec::new();
            archive.by_name(&format!("ai/openidea/kotlin/{class}.class")).unwrap().read_to_end(&mut bytes).unwrap();
            assert_eq!(u16::from_be_bytes([bytes[6], bytes[7]]), major);
        }
        std::fs::write(&path, "incomplete").unwrap();
        assert_eq!(super::kotlin_bridge_bundle(directory.path()), Some(path.clone()));
        assert_eq!(std::fs::read(path).unwrap(), expected);
    }
}

/// Installs the app-owned JDT LS command bundle, falling back to ordinary LSP on IO failure.
pub fn usages_bundle(data_dir: &Path) -> Option<PathBuf> {
    install_bundle(
        data_dir,
        "java-usages",
        "1.23.2",
        include_bytes!("../../../java/java-usages/openidea-java-usages.jar"),
    )
}

/// Extracts the JDBC bridge into the application's data directory.
pub fn jdbc_bridge_jar(data_dir: &Path) -> Option<PathBuf> {
    install_bundle(
        data_dir,
        "jdbc-bridge",
        "2.0.0",
        include_bytes!("../../../java/jdbc-bridge/openidea-jdbc-bridge.jar"),
    )
}

/// Extracts the JUnit test runner (`java/junit-runner`; JUnit Platform and JUnit 4) into the application's data directory.
pub fn junit_runner_jar(data_dir: &Path) -> Option<PathBuf> {
    install_bundle(
        data_dir,
        "junit-runner",
        "1.0.0",
        include_bytes!("../../../java/junit-runner/openidea-junit-runner.jar"),
    )
}

/// Extracts the Android preview host helper (`java/android-preview`) into the application's data directory.
pub fn android_preview_jar(data_dir: &Path) -> Option<PathBuf> {
    install_bundle(
        data_dir,
        "android-preview",
        "1.0.0",
        include_bytes!("../../../java/android-preview/openidea-android-preview.jar"),
    )
}

/// The IDE's Java build (`java/java-build`): the resident javac server and the Maven
/// extension that records the build model.
const JAVA_BUILD: &[u8] = include_bytes!("../../../java/java-build/openidea-java-build.jar");

/// Extracts the Java build jar into the application's data directory.
pub fn java_build_jar(data_dir: &Path) -> Option<PathBuf> {
    install_bundle(data_dir, "java-build", "1.0.0", JAVA_BUILD)
}

/// Changes whenever the embedded Java build jar does (FNV-1a of its bytes), so build models
/// recorded by an older extension are prepared again.
pub fn java_build_version() -> String {
    let hash =
        JAVA_BUILD.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ u64::from(*b)).wrapping_mul(0x100_0000_01b3));
    format!("{hash:016x}")
}

/// The JUnit Platform launcher a test classpath needs to start the runner.
#[derive(Debug, PartialEq)]
pub enum JunitLauncher {
    /// The classpath has `junit-platform-launcher` already.
    OnClasspath,
    /// `junit-platform-launcher` of the engine's version, next to the engine jar in its repository.
    Found(PathBuf),
    /// Not found locally: the engine's version, to download.
    Missing(String),
    /// No `junit-platform-engine`, but JUnit 4: the runner uses JUnit 4's own `JUnitCore`.
    Junit4,
    /// No `junit-platform-engine`, but TestNG: the runner uses TestNG's own API.
    Testng,
    /// Neither the JUnit Platform, JUnit 4 nor TestNG on the classpath.
    NoPlatform,
}

/// Like IDEA, the launcher must match the engine's version: a project usually depends on
/// `junit-jupiter` only, which brings the engine but no launcher. The Maven local repository
/// (`…/junit-platform-engine/<v>/…jar`) and the Gradle cache (`…/junit-platform-engine/<v>/<sha1>/…jar`)
/// keep the launcher in a sibling folder.
pub fn junit_launcher(class_paths: &[String]) -> JunitLauncher {
    let name = |p: &str| Path::new(p).file_name().and_then(|n| n.to_str()).unwrap_or_default().to_owned();
    // The console standalone jar holds the launcher and the engines.
    if class_paths.iter().any(|p| {
        let file = name(p);
        file == "junit-platform-launcher.jar"
            || file.starts_with("junit-platform-launcher-")
            || file.starts_with("junit-platform-console-standalone")
    }) {
        return JunitLauncher::OnClasspath;
    }
    let Some((engine, version)) = class_paths.iter().find_map(|p| {
        let version = name(p).strip_prefix("junit-platform-engine-")?.strip_suffix(".jar")?.to_owned();
        Some((PathBuf::from(p), version))
    }) else {
        // A hand-filled `lib` folder may hold a jar without a version (`junit.jar`, `testng.jar`).
        let has = |exact: &[&str], prefixes: &[&str]| {
            class_paths.iter().any(|p| {
                let name = name(p);
                name.ends_with(".jar")
                    && (exact.contains(&name.as_str()) || prefixes.iter().any(|prefix| name.starts_with(prefix)))
            })
        };
        return if has(&["junit.jar", "junit4.jar"], &["junit-4.", "junit4-", "junit-dep-4."]) {
            JunitLauncher::Junit4
        } else if has(&["testng.jar"], &["testng-"]) {
            JunitLauncher::Testng
        } else {
            JunitLauncher::NoPlatform
        };
    };
    let jar = format!("junit-platform-launcher-{version}.jar");
    let artifact = engine.ancestors().find(|a| a.file_name().is_some_and(|n| n == "junit-platform-engine"));
    let launcher_dir = artifact.and_then(Path::parent).map(|d| d.join("junit-platform-launcher").join(&version));
    let found = launcher_dir.and_then(|dir| {
        let direct = dir.join(&jar);
        if direct.is_file() {
            return Some(direct);
        }
        std::fs::read_dir(&dir).ok()?.flatten().map(|e| e.path().join(&jar)).find(|p| p.is_file())
    });
    match found {
        Some(path) => JunitLauncher::Found(path),
        None => JunitLauncher::Missing(version),
    }
}

#[cfg(test)]
mod junit_launcher_tests {
    use super::{JunitLauncher, junit_launcher};

    #[test]
    fn recognizes_unversioned_junit_launcher_on_the_classpath() {
        let engine = "lib/junit-platform-engine-1.11.4.jar";
        let launcher = "lib/junit-platform-launcher.jar";
        assert_eq!(junit_launcher(&[engine.into(), launcher.into()]), JunitLauncher::OnClasspath);
        assert_eq!(junit_launcher(&[launcher.into()]), JunitLauncher::OnClasspath);
        assert_eq!(
            junit_launcher(&[engine.into(), "lib/junit-platform-launcher.jar.bak".into()]),
            JunitLauncher::Missing("1.11.4".into())
        );
    }

    #[test]
    fn finds_the_launcher_of_the_engine_version_in_maven_and_gradle_repositories() {
        let dir = tempfile::tempdir().unwrap();
        let s = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let maven = dir.path().join("m2/org/junit/platform");
        let maven_engine = maven.join("junit-platform-engine/1.11.3/junit-platform-engine-1.11.3.jar");
        let maven_launcher = maven.join("junit-platform-launcher/1.11.3/junit-platform-launcher-1.11.3.jar");
        let gradle = dir.path().join("gradle/files-2.1/org.junit.platform");
        let gradle_engine = gradle.join("junit-platform-engine/1.10.2/aaa/junit-platform-engine-1.10.2.jar");
        let gradle_launcher = gradle.join("junit-platform-launcher/1.10.2/bbb/junit-platform-launcher-1.10.2.jar");
        for jar in [&maven_engine, &maven_launcher, &gradle_engine, &gradle_launcher] {
            std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
            std::fs::write(jar, "").unwrap();
        }
        assert_eq!(junit_launcher(&["classes".into(), s(&maven_engine)]), JunitLauncher::Found(maven_launcher));
        assert_eq!(junit_launcher(&[s(&gradle_engine)]), JunitLauncher::Found(gradle_launcher));
        let other = dir.path().join("lib/junit-platform-engine-1.9.0.jar");
        assert_eq!(junit_launcher(&[s(&other)]), JunitLauncher::Missing("1.9.0".into()));
        assert_eq!(
            junit_launcher(&[s(&other), "/x/junit-platform-launcher-1.9.0.jar".into()]),
            JunitLauncher::OnClasspath
        );
        assert_eq!(junit_launcher(&["/x/junit-4.13.2.jar".into()]), JunitLauncher::Junit4);
        assert_eq!(junit_launcher(&["/x/junit.jar".into()]), JunitLauncher::Junit4);
        assert_eq!(junit_launcher(&["/x/testng-7.10.2.jar".into()]), JunitLauncher::Testng);
        assert_eq!(junit_launcher(&["/x/testng.jar".into()]), JunitLauncher::Testng);
        assert_eq!(
            junit_launcher(&["/x/testng-7.10.2.jar".into(), s(&other)]),
            JunitLauncher::Missing("1.9.0".into()),
            "a mixed classpath needs the launcher for its JUnit 5 tests"
        );
        assert_eq!(
            junit_launcher(&["/x/junit-platform-console-standalone-1.10.2.jar".into()]),
            JunitLauncher::OnClasspath
        );
        assert_eq!(
            junit_launcher(&["/x/junit-jupiter-api-5.10.2.jar".into(), "/x/testng-sources.zip".into()]),
            JunitLauncher::NoPlatform
        );
    }
}

/// Installs the app-owned JDT LS bundle that inspects java-debug's JVMs.
pub fn jvm_inspect_bundle(data_dir: &Path) -> Option<PathBuf> {
    install_bundle(
        data_dir,
        "jvm-inspect",
        "1.3.0",
        include_bytes!("../../../java/jvm-inspect/openidea-jvm-inspect.jar"),
    )
}

/// `version` must match the jar's `Bundle-Version`: jdtls (OSGi) caches bundles by it.
fn install_bundle(data_dir: &Path, stem: &str, version: &str, bytes: &'static [u8]) -> Option<PathBuf> {
    let extension = data_dir.join(format!("{stem}-{version}.jar"));
    if std::fs::read(&extension).is_ok_and(|old| old == bytes) {
        clean_bundles(data_dir, stem, &extension);
        return Some(extension);
    }
    // Write then rename: another window must never read a partially written jar.
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    let temporary = data_dir.join(format!("{stem}-{}-{nonce}.tmp", std::process::id()));
    let result = std::fs::create_dir_all(data_dir)
        .and_then(|_| std::fs::write(&temporary, bytes))
        .and_then(|_| std::fs::rename(&temporary, &extension));
    match result {
        Ok(()) => {
            clean_bundles(data_dir, stem, &extension);
            Some(extension)
        }
        Err(e) => {
            let _ = std::fs::remove_file(&temporary);
            if std::fs::read(&extension).is_ok_and(|old| old == bytes) {
                clean_bundles(data_dir, stem, &extension);
                return Some(extension);
            }
            tracing::warn!("JDT LS extension {stem} unavailable: {e}");
            None
        }
    }
}

fn clean_bundles(data_dir: &Path, stem: &str, current: &Path) {
    let Ok(entries) = std::fs::read_dir(data_dir) else { return };
    let prefix = format!("{stem}-");
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        let Some(suffix) = name.strip_prefix(prefix.as_str()) else { continue };
        let numeric = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
        let old_jar = suffix.strip_suffix(".jar").is_some_and(|v| {
            let parts: Vec<_> = v.split('.').collect();
            parts.len() == 3 && parts.into_iter().all(numeric)
        }) && path != current;
        // Preserve recent temporary files: another window may still be installing.
        let stale_temp = suffix
            .strip_suffix(".tmp")
            .and_then(|v| v.split_once('-'))
            .is_some_and(|(pid, nonce)| numeric(pid) && numeric(nonce))
            && entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age.as_secs() > 24 * 60 * 60);
        if old_jar || stale_temp {
            // A running server can hold an old bundle open on Windows.
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod usages_bundle_tests {
    #[test]
    fn cleans_old_bundles_and_abandoned_temporary_files_on_install_and_reuse() {
        let dir = tempfile::tempdir().unwrap();
        for reuse in [false, true] {
            let old = dir.path().join("java-usages-1.0.0.jar");
            let stale = dir.path().join("java-usages-123-456.tmp");
            std::fs::write(&old, b"old").unwrap();
            std::fs::write(&stale, b"partial").unwrap();
            let times = std::fs::FileTimes::new()
                .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(48 * 60 * 60));
            std::fs::File::options().write(true).open(&stale).unwrap().set_times(times).unwrap();
            for name in ["java-usages-123-789.tmp", "java-usages-custom.jar", "other.jar", "java-usages-not-ours.tmp"] {
                std::fs::write(dir.path().join(name), b"keep").unwrap();
            }
            let jar = super::usages_bundle(dir.path()).unwrap();
            assert!(jar.exists());
            assert!(!old.exists(), "reuse={reuse}");
            assert!(!stale.exists(), "reuse={reuse}");
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 5);
        }
    }

    #[test]
    fn jvm_inspect_bundle_installs_and_cleans_old_versions() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["jvm-inspect-0.9.0.jar", "java-usages-1.7.0.jar"] {
            std::fs::write(dir.path().join(name), b"old").unwrap();
        }
        let jar = super::jvm_inspect_bundle(dir.path()).unwrap();
        assert_eq!(jar, dir.path().join("jvm-inspect-1.3.0.jar"));
        assert_eq!(std::fs::read(&jar).unwrap(), include_bytes!("../../../java/jvm-inspect/openidea-jvm-inspect.jar"));
        assert!(!dir.path().join("jvm-inspect-0.9.0.jar").exists());
        assert_eq!(std::fs::read(dir.path().join("java-usages-1.7.0.jar")).unwrap(), b"old");
    }

    #[test]
    fn installs_the_exact_bundle_and_reuses_it() {
        let dir = tempfile::tempdir().unwrap();
        let jar = super::usages_bundle(dir.path()).unwrap();
        assert_eq!(std::fs::read(&jar).unwrap(), include_bytes!("../../../java/java-usages/openidea-java-usages.jar"));
        assert_eq!(super::usages_bundle(dir.path()), Some(jar));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn android_preview_jar_installs_and_matches_embedded_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let jar = super::android_preview_jar(dir.path()).unwrap();
        assert_eq!(jar, dir.path().join("android-preview-1.0.0.jar"));
        assert_eq!(
            std::fs::read(&jar).unwrap(),
            include_bytes!("../../../java/android-preview/openidea-android-preview.jar")
        );
    }
}
