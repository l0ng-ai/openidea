//! Starting jdtls on the JVM directly instead of through its launcher scripts.
//!
//! The release ships `bin/jdtls` (Python), `bin/jdtls.py` and, for Windows,
//! `bin/jdtls.bat`, which runs `python` and then `pause`. Each needs a Python
//! interpreter; without one the batch file prints `pause`'s prompt in the console
//! code page and exits. The command line the script builds is reproduced here, so
//! only a JDK is needed.

use crate::java::{Jdk, jdk_at};
use ide_language::LanguageServerConfig;
use std::path::{Path, PathBuf};

/// The parts of a jdtls install the JVM is started with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JdtlsInstall {
    /// `plugins/org.eclipse.equinox.launcher_<version>.jar`.
    pub launcher: PathBuf,
    /// The shared, read-only OSGi configuration for this platform (`config_win`, `config_mac_arm`…).
    pub config: PathBuf,
}

/// Names of the release's launcher scripts; anything else is the user's own wrapper.
const SCRIPTS: &[&str] = &["jdtls", "jdtls.bat", "jdtls.cmd", "jdtls.py"];

/// The directory with `plugins/` of the jdtls `executable` belongs to (`<home>/bin/jdtls`,
/// or Homebrew's `<prefix>/bin/jdtls` wrapper with the install under `libexec`).
pub fn jdtls_home(executable: &Path) -> Option<PathBuf> {
    let exe = ide_core::canonicalize(executable).ok()?;
    let home = exe.parent()?.parent()?;
    [home.to_path_buf(), home.join("libexec")].into_iter().find(|h| h.join("plugins").is_dir())
}

/// Shared configuration directories to try, best first, for `os` / `arch`
/// (`std::env::consts` values), as the release names them.
pub fn config_dir_names(os: &str, arch: &str) -> Vec<String> {
    let base = match os {
        "windows" => "config_win",
        "macos" => "config_mac",
        _ => "config_linux",
    };
    let mut names = Vec::new();
    if arch == "aarch64" {
        names.push(format!("{base}_arm"));
    }
    names.push(base.to_owned());
    names
}

/// The launcher jar and configuration of the install at `home`, when it has the
/// release layout.
pub fn find_install(home: &Path, os: &str, arch: &str) -> Option<JdtlsInstall> {
    let plugins = home.join("plugins");
    let unversioned = plugins.join("org.eclipse.equinox.launcher.jar");
    let launcher = if unversioned.is_file() {
        unversioned
    } else {
        let mut jars: Vec<PathBuf> = std::fs::read_dir(&plugins)
            .ok()?
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
                    // Not the native fragments (`org.eclipse.equinox.launcher.win32.win32.x86_64_…`).
                    n.starts_with("org.eclipse.equinox.launcher_") && n.ends_with(".jar")
                })
            })
            .collect();
        jars.sort();
        jars.pop()?
    };
    let config =
        config_dir_names(os, arch).into_iter().map(|n| home.join(n)).find(|d| d.join("config.ini").is_file())?;
    Some(JdtlsInstall { launcher, config })
}

/// Arguments meant for the launcher script, sorted out.
#[derive(Debug, Default, PartialEq, Eq)]
struct ScriptArgs {
    jvm: Vec<String>,
    java: Option<String>,
    data: Option<String>,
    rest: Vec<String>,
}

fn split_script_args(args: &[String]) -> ScriptArgs {
    let mut out = ScriptArgs::default();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if let Some(v) = a.strip_prefix("--jvm-arg=") {
            out.jvm.push(v.to_owned());
        } else if a == "--jvm-arg" {
            out.jvm.extend(it.next().cloned());
        } else if let Some(v) = a.strip_prefix("--java-executable=") {
            out.java = Some(v.to_owned());
        } else if a == "--java-executable" {
            out.java = it.next().cloned();
        } else if a == "-data" {
            out.data = it.next().cloned();
        } else if let Some(v) = a.strip_prefix("-data=") {
            out.data = Some(v.to_owned());
        } else if a != "--validate-java-version" && a != "--no-validate-java-version" {
            out.rest.push(a.clone());
        }
    }
    out
}

/// JVM options jdtls runs with unless the user's set the same thing: G1 with a periodic
/// collection while idle and a narrow free-heap band, so the heap shrinks and memory goes
/// back to the OS once an import or a build is over (a parallel collector keeps its peak
/// committed for good), a 2 GB heap limit (the JVM's own is a quarter of physical
/// memory), an exit once the heap is exhausted (the server would answer nothing for minutes;
/// it is restarted instead), no JVM logging on stdout (the LSP channel), and no scan for
/// installed JDKs at start (they are passed as `java.configuration.runtimes`).
pub const DEFAULT_VM_ARGS: &[&str] = &[
    "-XX:+UseG1GC",
    "-XX:G1PeriodicGCInterval=60000",
    "-XX:MinHeapFreeRatio=10",
    "-XX:MaxHeapFreeRatio=30",
    "-Dsun.zip.disableMemoryMapping=true",
    "-Xmx2G",
    "-Xms100m",
    "-XX:+ExitOnOutOfMemoryError",
    "-Xlog:disable",
    "-DDetectVMInstallationsJob.disabled=true",
    "-Daether.dependencyCollector.impl=bf",
];

/// What a JVM option sets, so two options setting the same thing can be told apart:
/// `-Xmx2G` and `-XX:MaxRAMPercentage=50` both set the heap limit.
fn option_key(arg: &str) -> Option<String> {
    let key = if let Some(name) = arg.strip_prefix("-XX:") {
        let name = name.trim_start_matches(['+', '-']);
        let name = name.split_once('=').map_or(name, |(n, _)| n);
        match name {
            "MaxHeapSize" | "MaxRAM" | "MaxRAMPercentage" | "MaxRAMFraction" => "Xmx".to_owned(),
            // The JVM rejects a minimum above the maximum, so they go together.
            "MinHeapFreeRatio" | "MaxHeapFreeRatio" => "XX:HeapFreeRatio".to_owned(),
            "InitialHeapSize" | "InitialRAMPercentage" | "InitialRAMFraction" => "Xms".to_owned(),
            _ if is_collector(name) => "collector".to_owned(),
            _ => format!("XX:{name}"),
        }
    } else if let Some(prop) = arg.strip_prefix("-D") {
        format!("D:{}", prop.split_once('=').map_or(prop, |(k, _)| k))
    } else if arg.starts_with("-Xlog") {
        "Xlog".to_owned()
    } else if arg.starts_with("-Xmx") {
        "Xmx".to_owned()
    } else if arg.starts_with("-Xms") {
        "Xms".to_owned()
    } else {
        return None;
    };
    Some(key)
}

/// `UseParallelGC`, `UseG1GC`, `UseZGC`, `UseShenandoahGC`, `UseSerialGC`, `UseEpsilonGC`…
fn is_collector(name: &str) -> bool {
    name.starts_with("Use") && name.ends_with("GC") && name.len() > "UseGC".len()
}

/// Our tuning of the default collector, meant for it alone.
const COLLECTOR_TUNING: &[&str] = &["G1PeriodicGCInterval", "HeapFreeRatio"];

/// [`DEFAULT_VM_ARGS`] less what `user` (the JVM options already on the command line)
/// sets itself. Choosing a collector drops our collector and its tuning altogether.
pub fn default_vm_args(user: &[String]) -> Vec<String> {
    let user_keys: Vec<String> = user.iter().filter_map(|a| option_key(a)).collect();
    let own_collector = user_keys.iter().any(|k| k == "collector");
    DEFAULT_VM_ARGS
        .iter()
        .filter(|arg| {
            let key = option_key(arg).expect("default JVM options are keyed");
            let tuning = COLLECTOR_TUNING.iter().any(|t| key == format!("XX:{t}"));
            !user_keys.contains(&key) && !(own_collector && (key == "collector" || tuning))
        })
        .map(|a| a.to_string())
        .collect()
}

/// Adds the [`DEFAULT_VM_ARGS`] the launch doesn't override to `args` (meant for the
/// launcher script, so as `--jvm-arg=`), ahead of the user's own.
pub fn add_default_vm_args(args: &mut Vec<String>) {
    let defaults = default_vm_args(&split_script_args(args).jvm);
    args.splice(0..0, defaults.into_iter().map(|a| format!("--jvm-arg={a}")));
}

/// The JVM command line `bin/jdtls` builds: its system properties and module
/// options, the user's `--jvm-arg`s, then the Equinox launcher with `-nosplash` and
/// `-data`. Without `-nosplash` the launcher's native library loads AppKit on macOS,
/// which registers the server as an app that never answers events and shows as
/// "Not Responding" in Activity Monitor.
pub fn java_args(install: &JdtlsInstall, java_major: u32, script_args: &[String]) -> Vec<String> {
    let parsed = split_script_args(script_args);
    let mut args: Vec<String> = Vec::new();
    if java_major >= 24 {
        args.extend(["-Djdk.xml.maxGeneralEntitySizeLimit=0".into(), "-Djdk.xml.totalEntitySizeLimit=0".into()]);
    }
    args.extend(
        [
            "-Declipse.application=org.eclipse.jdt.ls.core.id1",
            "-Dosgi.bundles.defaultStartLevel=4",
            "-Declipse.product=org.eclipse.jdt.ls.core.product",
            "-Dosgi.checkConfiguration=true",
        ]
        .map(String::from),
    );
    args.push(format!("-Dosgi.sharedConfiguration.area={}", install.config.to_string_lossy()));
    args.extend(
        [
            "-Dosgi.sharedConfiguration.area.readOnly=true",
            "-Dosgi.configuration.cascaded=true",
            "--add-modules=ALL-SYSTEM",
            "--add-opens",
            "java.base/java.util=ALL-UNNAMED",
            "--add-opens",
            "java.base/java.lang=ALL-UNNAMED",
        ]
        .map(String::from),
    );
    args.extend(parsed.jvm);
    args.extend(["-jar".to_owned(), install.launcher.to_string_lossy().into_owned()]);
    if !parsed.rest.iter().any(|a| a == "-nosplash") {
        args.push("-nosplash".to_owned());
    }
    if let Some(data) = parsed.data {
        args.extend(["-data".to_owned(), data]);
    }
    args.extend(parsed.rest);
    args
}

/// Whether `script` is a hand-written `jdtls` that starts the Equinox launcher with `java -jar`
/// itself, like the one opencode puts into a JDK's `bin` (#6062). It knows none of the release
/// script's options: each `--jvm-arg=` (the Lombok agent, heap, proxy) reaches jdtls as an
/// application argument instead of a JVM option, and its own `-data` comes before the IDE's.
fn is_plain_launcher_wrapper(script: &Path) -> bool {
    if std::fs::metadata(script).map_or(true, |m| m.len() > 64 * 1024) {
        return false;
    }
    let Ok(bytes) = std::fs::read(script) else { return false };
    let text = String::from_utf8_lossy(&bytes);
    text.contains("org.eclipse.equinox.launcher") && !text.contains("--jvm-arg")
}

/// Picks the `jdtls` to start when the first one on `PATH` is a [plain launcher
/// wrapper](is_plain_launcher_wrapper): the next one there that isn't, else the IDE's own
/// install (`managed`, `<tools>/jdtls/bin/jdtls`), which is offered for install while missing.
/// A command naming a path is the user's choice and kept.
pub fn skip_plain_launcher_wrappers(cfg: &mut LanguageServerConfig, managed: &Path) {
    if cfg.name != "jdtls" || Path::new(&cfg.command).components().count() != 1 {
        return;
    }
    let search = cfg.env.get("PATH").map(std::ffi::OsString::from).unwrap_or_else(ide_core::tool_path::search_path);
    let mut candidates = std::env::split_paths(&search)
        .filter(|dir| !dir.as_os_str().is_empty())
        .filter_map(|dir| ide_core::process::find_executable(&cfg.command, dir.as_os_str()));
    let Some(first) = candidates.next() else { return };
    if !is_plain_launcher_wrapper(&first) {
        return;
    }
    let chosen = candidates.find(|c| !is_plain_launcher_wrapper(c)).unwrap_or_else(|| managed.to_path_buf());
    tracing::warn!(
        "{} starts jdtls with `java -jar` itself and ignores the IDE's JVM arguments (Lombok agent, \
         workspace); using {} instead",
        first.display(),
        chosen.display()
    );
    cfg.command = chosen.to_string_lossy().into_owned();
}

/// The release script a `jdtls` command on `PATH` resolves to: itself when it
/// already is one, or the script its Scoop shim launches. `None` for a command
/// that is neither a release script nor a jdtls Scoop shim.
///
/// Shared with [`crate::java::jdtls_min_java`], which needs the same install
/// root to read the bundles' required Java version.
pub(crate) fn script_for(cfg: &LanguageServerConfig) -> Option<PathBuf> {
    if cfg.name != "jdtls" {
        return None;
    }
    let search = cfg.env.get("PATH").map(std::ffi::OsString::from).or_else(|| std::env::var_os("PATH"));
    let script = search.and_then(|s| ide_core::process::find_executable(&cfg.command, &s))?;
    let resolved = ide_core::canonicalize(script).ok()?;
    let name = resolved.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase());
    match name.as_deref() {
        Some(n) if SCRIPTS.contains(&n) => Some(resolved),
        // A scoop shim (`shims\jdtls.exe` from PATHEXT) hides the release
        // layout behind itself (issue #794); follow its `.shim` to the script.
        Some("jdtls.exe") if cfg!(windows) => shim_target(&resolved),
        _ => None,
    }
}

/// Scoop shims either point at the release script or run Python with the
/// script in `args`. Paths may be quoted and contain spaces and backslashes.
fn shim_target(shim_exe: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(shim_exe.with_extension("shim")).ok()?;
    let entry = |name: &str| {
        text.trim_start_matches('\u{feff}').lines().find_map(|line| {
            let (key, value) = line.split_once('=')?;
            if !key.trim().eq_ignore_ascii_case(name) {
                return None;
            }
            let value = value.trim();
            let value = value.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(value);
            (!value.is_empty()).then_some(value)
        })
    };
    let name = |path: &str| path.rsplit(['/', '\\']).next().unwrap_or(path).to_ascii_lowercase();
    let path = entry("path")?;
    if SCRIPTS.contains(&name(path).as_str()) {
        return Some(PathBuf::from(path));
    }
    if !matches!(name(path).as_str(), "python.exe" | "python3.exe" | "pythonw.exe") {
        return None;
    }
    let script = entry("args")?;
    SCRIPTS.contains(&name(script).as_str()).then(|| PathBuf::from(script))
}

/// Rewrites a jdtls launch (`command` = the release's script, `JAVA_HOME` chosen by
/// [`crate::java::configure_jdtls`]) to start `java` directly. Left unchanged when the
/// command is someone's own wrapper, the install has another layout, or no JDK is set
/// (the launch then reports why).
pub fn launch_directly(cfg: &mut LanguageServerConfig) {
    if cfg.name != "jdtls" || cfg.launch_error.is_some() {
        return;
    }
    let Some(script) = script_for(cfg) else { return };
    let home = jdtls_home(&script);
    let Some(install) = home.as_deref().and_then(|h| find_install(h, std::env::consts::OS, std::env::consts::ARCH))
    else {
        return;
    };
    let own_java = split_script_args(&cfg.args).java.map(PathBuf::from);
    let jdk: Option<(PathBuf, Jdk)> = match own_java {
        Some(java) => java.parent().and_then(Path::parent).and_then(jdk_at).map(|jdk| (java, jdk)),
        None => cfg.env.get("JAVA_HOME").and_then(|h| jdk_at(Path::new(h))).map(|jdk| {
            let java = crate::java::java_executable(&jdk.home);
            (java, jdk)
        }),
    };
    let Some((java, jdk)) = jdk.filter(|(java, _)| java.is_file()) else { return };
    if let Some(error) = crate::java::server_jdk_metadata_error(&jdk, crate::java::jdtls_min_java(cfg))
        .or_else(|| crate::java::java_execution_error(&java))
    {
        cfg.launch_error = Some(error);
        return;
    }
    let area = home.as_deref().and_then(|home| configuration_area(home, &cfg.args, dirs::cache_dir()));
    cfg.args = java_args(&install, jdk.major, &cfg.args);
    if let Some(area) = area
        && let Some(jar) = cfg.args.iter().position(|a| a == "-jar")
    {
        cfg.args.insert(jar, format!("-Dosgi.configuration.area={}", area.to_string_lossy()));
    }
    cfg.command = java.to_string_lossy().into_owned();
}

/// Equinox extracts bundle files, jdtls's Gradle init scripts among them, into its writable
/// configuration area, `<home>/configuration` unless the launch names one. jdtls passes those
/// scripts to every Gradle import as `--init-script` arguments, and Buildship stores a build's
/// arguments joined by spaces and splits them again. Under a home with spaces (macOS's
/// `Application Support`) each import that sets a Gradle JDK, user home or argument then fails
/// with "The specified initialization script '…/Application' does not exist". Such a home
/// gets an area without spaces in the user's cache directory, one per install.
fn configuration_area(home: &Path, args: &[String], cache: Option<PathBuf>) -> Option<PathBuf> {
    let parsed = split_script_args(args);
    let named = parsed.jvm.iter().any(|a| a.starts_with("-Dosgi.configuration.area="))
        || parsed.rest.iter().any(|a| a == "-configuration");
    if named || !home.join("configuration").to_string_lossy().contains(char::is_whitespace) {
        return None;
    }
    let mut hash = 0xcbf29ce484222325u64;
    for byte in home.to_string_lossy().bytes() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
    }
    Some(cache?.join("openidea").join("jdtls-configuration").join(format!("{hash:016x}")))
        .filter(|area| !area.to_string_lossy().contains(char::is_whitespace))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_home_with_spaces_gets_a_configuration_area_without_them() {
        let cache = Some(PathBuf::from("/cache"));
        let spaced = Path::new("/Users/me/Library/Application Support/openidea/tools/jdtls");
        let area = configuration_area(spaced, &[], cache.clone()).unwrap();
        assert!(area.starts_with("/cache/openidea/jdtls-configuration"));
        assert_eq!(configuration_area(spaced, &[], cache.clone()), Some(area), "one per install");
        assert_ne!(
            configuration_area(Path::new("/opt/My Tools/jdtls"), &[], cache.clone()),
            configuration_area(spaced, &[], cache.clone())
        );
        assert_eq!(configuration_area(Path::new("/opt/jdtls"), &[], cache.clone()), None, "the default is fine");
        let own = strings(&["--jvm-arg=-Dosgi.configuration.area=/mine"]);
        assert_eq!(configuration_area(spaced, &own, cache.clone()), None, "the user's area stays");
        assert_eq!(configuration_area(spaced, &strings(&["-configuration", "/mine"]), cache), None);
        assert_eq!(configuration_area(spaced, &[], Some(PathBuf::from("/My Cache"))), None);
    }

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|s| s.to_string()).collect()
    }

    /// What [`crate::java::configure_jdtls`] and the settings pass to the script.
    fn script_args(data: &str, agent: &str) -> Vec<String> {
        strings(&[
            "--jvm-arg=-Xmx2G",
            "-data",
            data,
            "--jvm-arg=-Djava.import.generatesMetadataFilesAtProjectRoot=false",
            &format!("--jvm-arg=-javaagent:{agent}"),
        ])
    }

    #[test]
    fn windows_command_line() {
        // The reporter's layout: a managed install under %APPDATA%, JDK 25, a user name with a space and CJK.
        let tools = r"C:\Users\张 三\AppData\Roaming\ai.l0ng.openidea\tools\jdtls";
        let install = JdtlsInstall {
            launcher: PathBuf::from(format!(r"{tools}\plugins\org.eclipse.equinox.launcher_1.7.0.v20250424-1814.jar")),
            config: PathBuf::from(format!(r"{tools}\config_win")),
        };
        let data = r"C:\Users\张 三\AppData\Roaming\ai.l0ng.openidea\lsp\jdtls\0123456789abcdef";
        let agent = r"C:\Users\张 三\AppData\Roaming\ai.l0ng.openidea\tools\lombok\bin\lombok.jar";
        let args = java_args(&install, 25, &script_args(data, agent));
        assert_eq!(
            args,
            strings(&[
                "-Djdk.xml.maxGeneralEntitySizeLimit=0",
                "-Djdk.xml.totalEntitySizeLimit=0",
                "-Declipse.application=org.eclipse.jdt.ls.core.id1",
                "-Dosgi.bundles.defaultStartLevel=4",
                "-Declipse.product=org.eclipse.jdt.ls.core.product",
                "-Dosgi.checkConfiguration=true",
                &format!(r"-Dosgi.sharedConfiguration.area={tools}\config_win"),
                "-Dosgi.sharedConfiguration.area.readOnly=true",
                "-Dosgi.configuration.cascaded=true",
                "--add-modules=ALL-SYSTEM",
                "--add-opens",
                "java.base/java.util=ALL-UNNAMED",
                "--add-opens",
                "java.base/java.lang=ALL-UNNAMED",
                "-Xmx2G",
                "-Djava.import.generatesMetadataFilesAtProjectRoot=false",
                &format!("-javaagent:{agent}"),
                "-jar",
                &format!(r"{tools}\plugins\org.eclipse.equinox.launcher_1.7.0.v20250424-1814.jar"),
                "-nosplash",
                "-data",
                data,
            ])
        );
    }

    fn keep(user: &[&str]) -> Vec<String> {
        default_vm_args(&strings(user))
    }

    fn without(drop: &[&str]) -> Vec<String> {
        DEFAULT_VM_ARGS.iter().filter(|a| !drop.contains(a)).map(|a| a.to_string()).collect()
    }

    const G1: &[&str] =
        &["-XX:+UseG1GC", "-XX:G1PeriodicGCInterval=60000", "-XX:MinHeapFreeRatio=10", "-XX:MaxHeapFreeRatio=30"];
    const HEAP_FREE: &[&str] = &["-XX:MinHeapFreeRatio=10", "-XX:MaxHeapFreeRatio=30"];

    #[test]
    fn user_options_override_the_defaults() {
        assert_eq!(keep(&[]), without(&[]));
        assert_eq!(keep(&["-javaagent:/opt/lombok.jar", "-Dlog.level=ALL"]), without(&[]), "unrelated options");
        let cases: &[(&[&str], &[&str])] = &[
            (&["-Xmx4G"], &["-Xmx2G"]),
            (&["-Xmx512m"], &["-Xmx2G"]),
            (&["-XX:MaxHeapSize=3g"], &["-Xmx2G"]),
            (&["-XX:MaxRAMPercentage=40"], &["-Xmx2G"]),
            (&["-Xms1G"], &["-Xms100m"]),
            (&["-XX:InitialHeapSize=256m"], &["-Xms100m"]),
            (&["-XX:+UseParallelGC"], G1),
            (&["-XX:+UseZGC", "-XX:+ZGenerational"], G1),
            (&["-XX:+UseShenandoahGC"], G1),
            (&["-XX:+UseSerialGC"], G1),
            (&["-XX:-UseG1GC"], G1),
            (&["-XX:+UseG1GC"], G1),
            (&["-XX:G1PeriodicGCInterval=0"], &["-XX:G1PeriodicGCInterval=60000"]),
            (&["-XX:MinHeapFreeRatio=40"], HEAP_FREE),
            (&["-XX:MaxHeapFreeRatio=70"], HEAP_FREE),
            (&["-XX:-ExitOnOutOfMemoryError"], &["-XX:+ExitOnOutOfMemoryError"]),
            (&["-Xlog:gc*:file=gc.log"], &["-Xlog:disable"]),
            (&["-Dsun.zip.disableMemoryMapping=false"], &["-Dsun.zip.disableMemoryMapping=true"]),
            (&["-Daether.dependencyCollector.impl=df"], &["-Daether.dependencyCollector.impl=bf"]),
        ];
        for (user, dropped) in cases {
            assert_eq!(keep(user), without(dropped), "{user:?}");
        }
        // Not collectors: they keep ours.
        assert_eq!(keep(&["-XX:+UseStringDeduplication", "-XX:+UseCompressedOops"]), without(&[]));
    }

    #[test]
    fn defaults_go_ahead_of_the_users_options_once() {
        let user = strings(&["--jvm-arg=-Xmx4G", "-data", "/ws", "--jvm-arg", "-XX:+UseZGC"]);
        let mut args = user.clone();
        add_default_vm_args(&mut args);
        let dropped: Vec<&str> = G1.iter().copied().chain(["-Xmx2G"]).collect();
        let expected: Vec<String> =
            without(&dropped).into_iter().map(|a| format!("--jvm-arg={a}")).chain(user).collect();
        assert_eq!(args, expected);
        add_default_vm_args(&mut args);
        assert_eq!(args, expected, "idempotent");
    }

    #[test]
    fn windows_command_line_with_defaults() {
        // JDK 25 on Windows, "-Xmx3G" in the settings' JVM options.
        let tools = r"C:\Users\张 三\AppData\Roaming\ai.l0ng.openidea\tools\jdtls";
        let install = JdtlsInstall {
            launcher: PathBuf::from(format!(r"{tools}\plugins\org.eclipse.equinox.launcher_1.7.0.jar")),
            config: PathBuf::from(format!(r"{tools}\config_win")),
        };
        let mut script = strings(&["-data", r"C:\Users\张 三\ws", "--jvm-arg=-Xmx3G"]);
        add_default_vm_args(&mut script);
        let args = java_args(&install, 25, &script);
        let jar = args.iter().position(|a| a == "-jar").unwrap();
        let jvm = &args[..jar];
        for flag in ["-XX:+UseG1GC", "-XX:G1PeriodicGCInterval=60000", "-Xms100m", "-Xlog:disable", "-Xmx3G"] {
            assert!(jvm.contains(&flag.to_owned()), "{flag}: {jvm:?}");
        }
        let heap: Vec<&String> = jvm.iter().filter(|a| option_key(a).as_deref() == Some("Xmx")).collect();
        assert_eq!(heap, ["-Xmx3G"], "one heap limit, the user's");
        assert!(!jvm.iter().any(|a| a == "-Xms1G"), "{jvm:?}");
        assert_eq!(args[jar + 1], format!(r"{tools}\plugins\org.eclipse.equinox.launcher_1.7.0.jar"));
        assert_eq!(args[jar + 2..], strings(&["-nosplash", "-data", r"C:\Users\张 三\ws"]));
    }

    #[test]
    fn unix_command_line() {
        let install = JdtlsInstall {
            launcher: PathBuf::from(
                "/Users/me/Library/Application Support/ai.l0ng.openidea/tools/jdtls/plugins/org.eclipse.equinox.launcher_1.7.0.jar",
            ),
            config: PathBuf::from("/Users/me/Library/Application Support/ai.l0ng.openidea/tools/jdtls/config_mac_arm"),
        };
        let args = java_args(
            &install,
            21,
            &strings(&["--jvm-arg", "-Dlog.level=ALL", "--no-validate-java-version", "-data", "/d", "--extra"]),
        );
        assert_eq!(args[0], "-Declipse.application=org.eclipse.jdt.ls.core.id1", "no JDK 24+ flags on 21");
        assert!(args.contains(&"-Dosgi.sharedConfiguration.area=/Users/me/Library/Application Support/ai.l0ng.openidea/tools/jdtls/config_mac_arm".to_owned()));
        assert_eq!(
            args[args.len() - 8..],
            strings(&[
                "java.base/java.lang=ALL-UNNAMED",
                "-Dlog.level=ALL",
                "-jar",
                "/Users/me/Library/Application Support/ai.l0ng.openidea/tools/jdtls/plugins/org.eclipse.equinox.launcher_1.7.0.jar",
                "-nosplash",
                "-data",
                "/d",
                "--extra",
            ])
        );
        assert!(!args.iter().any(|a| a.contains("validate-java-version")));
        let own = java_args(&install, 21, &strings(&["-data", "/d", "-nosplash"]));
        assert_eq!(own.iter().filter(|a| *a == "-nosplash").count(), 1, "{own:?}");
    }

    #[test]
    fn config_dirs_per_platform() {
        assert_eq!(config_dir_names("windows", "x86_64"), ["config_win"]);
        assert_eq!(config_dir_names("windows", "aarch64"), ["config_win_arm", "config_win"]);
        assert_eq!(config_dir_names("macos", "aarch64"), ["config_mac_arm", "config_mac"]);
        assert_eq!(config_dir_names("linux", "x86_64"), ["config_linux"]);
    }

    #[test]
    fn finds_the_launcher_and_configuration_of_a_release_layout() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        std::fs::create_dir_all(home.join("plugins")).unwrap();
        for jar in [
            "org.eclipse.equinox.launcher_1.7.0.v20250424-1814.jar",
            "org.eclipse.equinox.launcher.win32.win32.x86_64_1.2.1300.v20250331-1702.jar",
            "org.eclipse.jdt.ls.core_1.50.0.jar",
        ] {
            std::fs::write(home.join("plugins").join(jar), "").unwrap();
        }
        assert_eq!(find_install(home, "windows", "x86_64"), None, "no configuration");
        for config in ["config_win", "config_mac", "config_mac_arm"] {
            std::fs::create_dir_all(home.join(config)).unwrap();
            std::fs::write(home.join(config).join("config.ini"), "").unwrap();
        }
        let win = find_install(home, "windows", "x86_64").unwrap();
        assert_eq!(win.launcher, home.join("plugins/org.eclipse.equinox.launcher_1.7.0.v20250424-1814.jar"));
        assert_eq!(win.config, home.join("config_win"));
        assert_eq!(find_install(home, "windows", "aarch64").unwrap().config, home.join("config_win"));
        assert_eq!(find_install(home, "macos", "aarch64").unwrap().config, home.join("config_mac_arm"));
    }

    #[test]
    fn a_plain_java_jar_wrapper_first_on_path_is_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let exe = |dir: &Path, text: &str| {
            std::fs::create_dir_all(dir).unwrap();
            let name = if cfg!(windows) { "jdtls.cmd" } else { "jdtls" };
            std::fs::write(dir.join(name), text).unwrap();
            #[cfg(unix)]
            std::fs::set_permissions(dir.join(name), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            dir.join(name)
        };
        // opencode's wrapper (#6062), then a release script.
        let wrapper = exe(
            &dir.path().join("jdk/bin"),
            "\"%JAVA_HOME%\\bin\\java\" -jar \"%JDTLS_HOME%\\plugins\\org.eclipse.equinox.launcher_1.7.100.jar\" -data \"%DATA_DIR%\" %*\n",
        );
        let release = exe(
            &dir.path().join("jdtls/bin"),
            "parser.add_argument('--jvm-arg', action='append')\nlauncher = 'org.eclipse.equinox.launcher_*.jar'\n",
        );
        let managed = dir.path().join("tools/jdtls/bin/jdtls");
        let cfg = |dirs: &[&Path]| -> LanguageServerConfig {
            let mut cfg: LanguageServerConfig = toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap();
            let path = std::env::join_paths(dirs.iter().map(|d| d.parent().unwrap())).unwrap();
            cfg.env.insert("PATH".into(), path.to_string_lossy().into_owned());
            cfg
        };

        let mut next = cfg(&[&wrapper, &release]);
        skip_plain_launcher_wrappers(&mut next, &managed);
        assert_eq!(Path::new(&next.command), release);

        let mut only = cfg(&[&wrapper]);
        skip_plain_launcher_wrappers(&mut only, &managed);
        assert_eq!(Path::new(&only.command), managed, "the IDE's install, offered while missing");

        let mut release_first = cfg(&[&release, &wrapper]);
        skip_plain_launcher_wrappers(&mut release_first, &managed);
        assert_eq!(release_first.command, "jdtls");

        // Wrappers that delegate (Homebrew's, a Scoop shim) and named commands are kept.
        let brew = exe(&dir.path().join("brew/bin"), "#!/bin/bash\nexec \"/opt/jdtls/libexec/bin/jdtls\" \"$@\"\n");
        let mut delegating = cfg(&[&brew, &release]);
        skip_plain_launcher_wrappers(&mut delegating, &managed);
        assert_eq!(delegating.command, "jdtls");
        let mut named = cfg(&[&wrapper]);
        named.command = wrapper.to_string_lossy().into_owned();
        skip_plain_launcher_wrappers(&mut named, &managed);
        assert_eq!(Path::new(&named.command), wrapper);
    }

    #[cfg(unix)]
    #[test]
    fn rewrites_the_release_script_to_java() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("jdtls");
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::create_dir_all(home.join("plugins")).unwrap();
        std::fs::write(home.join("plugins/org.eclipse.equinox.launcher_1.7.0.jar"), "").unwrap();
        for config in config_dir_names(std::env::consts::OS, std::env::consts::ARCH) {
            std::fs::create_dir_all(home.join(&config)).unwrap();
            std::fs::write(home.join(&config).join("config.ini"), "").unwrap();
        }
        let script = home.join("bin/jdtls");
        std::fs::write(&script, "#!/usr/bin/env python3\n").unwrap();
        std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let jdk = dir.path().join("jdk-25");
        std::fs::create_dir_all(jdk.join("bin")).unwrap();
        std::fs::write(
            jdk.join("release"),
            "JAVA_VERSION=\"25.0.1\"\nMODULES=\"java.base jdk.compiler jdk.jdi jdk.unsupported\"\n",
        )
        .unwrap();
        std::fs::write(jdk.join("bin/javac"), "").unwrap();
        crate::java::write_test_java(&jdk);

        let cfg = |command: &str| -> LanguageServerConfig {
            let mut cfg: LanguageServerConfig =
                toml::from_str(&format!("name = \"jdtls\"\ncommand = {command:?}")).unwrap();
            cfg.env.insert("PATH".into(), home.join("bin").to_string_lossy().into_owned());
            cfg.env.insert("JAVA_HOME".into(), jdk.to_string_lossy().into_owned());
            cfg.args = strings(&["-data", "/ws", "--jvm-arg=-Xmx1G"]);
            cfg
        };
        let mut direct = cfg("jdtls");
        launch_directly(&mut direct);
        let java = ide_core::canonicalize(&jdk).unwrap().join("bin/java");
        assert_eq!(Path::new(&direct.command), java);
        assert_eq!(direct.args[0], "-Djdk.xml.maxGeneralEntitySizeLimit=0");
        assert!(direct.args.iter().any(|a| a == "-Xmx1G"));
        let jar = direct.args.iter().position(|a| a == "-jar").unwrap();
        assert!(direct.args[jar + 1].ends_with("org.eclipse.equinox.launcher_1.7.0.jar"));
        assert_eq!(direct.args[jar + 2..], strings(&["-nosplash", "-data", "/ws"]));

        let jre = dir.path().join("jre-25");
        std::fs::create_dir_all(jre.join("bin")).unwrap();
        std::fs::write(jre.join("bin/java"), "").unwrap();
        std::fs::write(jre.join("release"), "JAVA_VERSION=\"25\"\nIMAGE_TYPE=\"JRE\"\n").unwrap();
        let mut overridden = cfg("jdtls");
        overridden.args.push(format!("--java-executable={}", jre.join("bin/java").display()));
        launch_directly(&mut overridden);
        assert!(overridden.launch_error.unwrap().contains("jdk.jdi"));

        let alternate = jdk.join("bin/alternate-java");
        std::fs::write(&alternate, "#!/bin/sh\nexit 126\n").unwrap();
        std::fs::set_permissions(&alternate, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let mut overridden = cfg("jdtls");
        overridden.args.push(format!("--java-executable={}", alternate.display()));
        launch_directly(&mut overridden);
        let error = overridden.launch_error.unwrap();
        assert!(error.contains(alternate.to_string_lossy().as_ref()) && error.contains("cannot run"), "{error}");

        let old = dir.path().join("jdk-17");
        std::fs::create_dir_all(old.join("bin")).unwrap();
        std::fs::write(old.join("release"), "JAVA_VERSION=\"17\"\n").unwrap();
        crate::java::write_test_java(&old);
        let mut overridden = cfg("jdtls");
        overridden.args.push(format!("--java-executable={}", old.join("bin/java").display()));
        launch_directly(&mut overridden);
        let error = overridden.launch_error.unwrap();
        assert!(error.contains(old.to_string_lossy().as_ref()) && error.contains("too old"), "{error}");

        // Someone's own wrapper, or no usable JDK: the command is kept.
        std::fs::write(home.join("bin/my-jdtls"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(home.join("bin/my-jdtls"), std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let mut own = cfg("my-jdtls");
        launch_directly(&mut own);
        assert_eq!(own.command, "my-jdtls");
        let mut no_jdk = cfg("jdtls");
        no_jdk.env.remove("JAVA_HOME");
        launch_directly(&mut no_jdk);
        assert_eq!(no_jdk.command, "jdtls");
        let mut failing = cfg("jdtls");
        failing.launch_error = Some("needs JDK 25".into());
        launch_directly(&mut failing);
        assert_eq!(failing.command, "jdtls");
    }

    #[test]
    fn reads_a_scoop_shims_path_entry() {
        let dir = tempfile::tempdir().unwrap();
        let shim = dir.path().join("jdtls.shim");
        let shim_exe = dir.path().join("jdtls.exe");
        std::fs::write(&shim, "path = C:\\apps\\jdtls\\current\\bin\\jdtls.cmd\nargs =\n").unwrap();
        assert_eq!(shim_target(&shim_exe), Some(PathBuf::from("C:\\apps\\jdtls\\current\\bin\\jdtls.cmd")));
        std::fs::write(&shim, "args = -x\n").unwrap();
        assert_eq!(shim_target(&shim_exe), None, "no path entry");
        std::fs::write(&shim, "path =\n").unwrap();
        assert_eq!(shim_target(&shim_exe), None, "empty path entry");
        assert_eq!(shim_target(&dir.path().join("other.exe")), None, "no shim file");
    }

    #[test]
    fn reads_real_scoop_python_shims_and_quoted_paths() {
        let dir = tempfile::tempdir().unwrap();
        let shim_exe = dir.path().join("jdtls.exe");
        let script = r"C:\Users\张 三\scoop\apps\jdtls\current\bin\jdtls";
        for descriptor in [
            format!("path = \"C:\\Python313\\python.exe\"\r\nargs = {script}\r\n"),
            format!("\u{feff}path = \"C:\\Python313\\python.exe\"\r\nargs = \"{script}\"\r\n"),
            format!("PATH = \"{script}\"\n"),
        ] {
            std::fs::write(shim_exe.with_extension("shim"), &descriptor).unwrap();
            assert_eq!(shim_target(&shim_exe), Some(PathBuf::from(script)), "{descriptor}");
        }
        for descriptor in [
            "path = \"C:\\Python313\\python.exe\"\n",
            "path = \"C:\\Python313\\python.exe\"\nargs = C:\\custom.py\n",
            "path = C:\\custom.exe\nargs = C:\\bin\\jdtls\n",
            "path = C:\\python.exe\nargs = C:\\bin\\jdtls --jvm-arg=-Xmx1g\n",
        ] {
            std::fs::write(shim_exe.with_extension("shim"), descriptor).unwrap();
            assert_eq!(shim_target(&shim_exe), None, "{descriptor}");
        }
    }

    /// Issue #794: scoop puts a `jdtls.exe` shim (plus its `.shim` descriptor) on
    /// PATH, hiding the release layout — the launch must follow the shim to the
    /// release script so the configured JDK applies.
    #[cfg(windows)]
    #[test]
    fn follows_a_scoop_shim_to_the_release_script() {
        let dir = tempfile::tempdir().unwrap();
        let shims = dir.path().join("shims");
        let home = dir.path().join("scoop with spaces").join("apps").join("jdtls").join("current");
        std::fs::create_dir_all(&shims).unwrap();
        std::fs::write(shims.join("jdtls.exe"), "shim binary").unwrap();
        std::fs::create_dir_all(home.join("bin")).unwrap();
        std::fs::write(home.join("bin").join("jdtls"), "# Python launcher\n").unwrap();
        std::fs::create_dir_all(home.join("plugins")).unwrap();
        std::fs::write(home.join("plugins/org.eclipse.equinox.launcher_1.7.0.jar"), "").unwrap();
        for config in config_dir_names(std::env::consts::OS, std::env::consts::ARCH) {
            std::fs::create_dir_all(home.join(&config)).unwrap();
            std::fs::write(home.join(&config).join("config.ini"), "").unwrap();
        }
        let jdk = dir.path().join("jdk-25");
        std::fs::create_dir_all(jdk.join("bin")).unwrap();
        std::fs::write(
            jdk.join("release"),
            "JAVA_VERSION=\"25.0.1\"\nMODULES=\"java.base jdk.compiler jdk.jdi jdk.unsupported\"\n",
        )
        .unwrap();
        std::fs::write(jdk.join("bin").join(crate::exe("javac")), "").unwrap();
        crate::java::write_test_java(&jdk);
        let target = format!(
            "path = \"C:\\Python313\\python.exe\"\nargs = {}\n",
            home.join("bin").join("jdtls").to_string_lossy()
        );
        std::fs::write(shims.join("jdtls.shim"), target).unwrap();

        let cfg = || -> LanguageServerConfig {
            let mut cfg: LanguageServerConfig = toml::from_str("name = \"jdtls\"\ncommand = \"jdtls\"").unwrap();
            cfg.env.insert("PATH".into(), shims.to_string_lossy().into_owned());
            cfg.env.insert("JAVA_HOME".into(), jdk.to_string_lossy().into_owned());
            cfg.args = strings(&["-data", r"C:\ws", "--jvm-arg=-Xmx1G"]);
            cfg
        };
        let mut direct = cfg();
        launch_directly(&mut direct);
        let java = ide_core::canonicalize(&jdk).unwrap().join("bin").join(crate::exe("java"));
        assert_eq!(Path::new(&direct.command), java);
        assert!(direct.args.iter().any(|a| a == "-Xmx1G"));
        let jar = direct.args.iter().position(|a| a == "-jar").unwrap();
        assert!(direct.args[jar + 1].ends_with("org.eclipse.equinox.launcher_1.7.0.jar"));
        assert_eq!(direct.args[jar + 2..], strings(&["-nosplash", "-data", r"C:\ws"]));

        // A shim whose descriptor is gone is someone's own wrapper: keep the command.
        std::fs::remove_file(shims.join("jdtls.shim")).unwrap();
        let mut own = cfg();
        launch_directly(&mut own);
        assert_eq!(own.command, "jdtls");
    }
}
