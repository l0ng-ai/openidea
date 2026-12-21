//! Writing a JFR recording before Stop ends the JVM. Stop on Windows ends the process tree at
//! once, so the JVM never writes the recording it would write on exit; `jcmd <pid> JFR.dump`
//! from the JDK that runs the program writes it first.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The name `-XX:StartFlightRecording` gives the recording, so `JFR.dump` finds it.
pub const RECORDING_NAME: &str = "openidea";

/// The longest the dump may take: below the 12 s a Stop waits for its `beforeStop` hook.
pub const JFR_DUMP_TIMEOUT: Duration = Duration::from_secs(10);

/// A process of a run's tree.
#[derive(Clone, Debug)]
pub struct RunProcess {
    pub pid: u32,
    /// The executable's path.
    pub exe: PathBuf,
    /// The command line, arguments joined by spaces.
    pub command_line: String,
}

/// The JVM of the run that records into `file`: a launcher (`cmd`, a wrapper script) or a JVM
/// the program started records nothing there.
fn recording_jvm<'a>(processes: &'a [RunProcess], file: &Path) -> Option<&'a RunProcess> {
    let file = comparable(&file.to_string_lossy());
    processes.iter().find(|p| {
        let stem = p.exe.file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
        let command_line = comparable(&p.command_line);
        matches!(stem.as_str(), "java" | "javaw")
            && command_line.contains("-xx:startflightrecording")
            && command_line.contains(&file)
    })
}

/// The spec's path comes back from the frontend as `C:/a/b`; the command line has `C:\a\b`,
/// and Windows paths ignore case.
fn comparable(text: &str) -> String {
    text.trim_start_matches(r"\\?\").replace('\\', "/").to_lowercase()
}

/// `jcmd` of the JDK `java` belongs to: `<jdk>/bin/java`, or `<jdk>/jre/bin/java` on JDK 8.
/// A JRE has none.
fn jcmd_of(java: &Path) -> Option<PathBuf> {
    let name = if cfg!(windows) { "jcmd.exe" } else { "jcmd" };
    let bin = java.parent()?;
    let jre_bin = bin.parent().filter(|jre| jre.file_name().is_some_and(|n| n == "jre"));
    std::iter::once(bin.to_path_buf())
        .chain(jre_bin.and_then(Path::parent).map(|jdk| jdk.join("bin")))
        .map(|dir| dir.join(name))
        .find(|p| p.is_file())
}

/// `jcmd <pid> JFR.dump name=openidea filename=<file>`.
fn dump_args(pid: u32, file: &Path) -> Vec<String> {
    vec![
        pid.to_string(),
        "JFR.dump".into(),
        format!("name={RECORDING_NAME}"),
        format!("filename={}", file.to_string_lossy()),
    ]
}

/// Runs `jcmd` with `args`, ending it after `timeout`; its output on success.
fn run_jcmd(jcmd: &Path, args: &[String], timeout: Duration) -> Result<String, String> {
    let mut child = ide_core::process::prepare(&mut Command::new(jcmd))
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot run {}: {e}", jcmd.display()))?;
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("jcmd did not answer within {} s", timeout.as_secs()));
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    let mut out = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        let _ = stdout.read_to_string(&mut out);
    }
    if let Some(mut stderr) = child.stderr.take() {
        let _ = stderr.read_to_string(&mut out);
    }
    // jcmd reports a failed command in its output and still exits with 0.
    if status.success() && !out.contains("Exception") && !out.contains("Could not") {
        Ok(out)
    } else {
        Err(out.trim().to_owned())
    }
}

/// Asks the JVM among `processes` that records into `file` to write its recording there now.
/// Blocking: call from a blocking thread.
pub fn dump_jfr_before_stop(processes: &[RunProcess], file: &Path) -> Result<(), String> {
    dump_with(processes, file, |jcmd, args| run_jcmd(jcmd, args, JFR_DUMP_TIMEOUT))
}

fn dump_with(
    processes: &[RunProcess],
    file: &Path,
    run: impl FnOnce(&Path, &[String]) -> Result<String, String>,
) -> Result<(), String> {
    let jvm = recording_jvm(processes, file).ok_or("no JVM of the run records with JFR")?;
    let jcmd = jcmd_of(&jvm.exe).ok_or_else(|| format!("no jcmd beside {}", jvm.exe.display()))?;
    run(&jcmd, &dump_args(jvm.pid, file))?;
    // The JVM creates the file when the recording starts: only content shows the dump worked.
    match std::fs::metadata(file) {
        Ok(m) if m.len() > 0 => Ok(()),
        _ => Err("jcmd wrote no recording".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jdk(dir: &Path, java_in: &str, jcmd_in: Option<&str>) -> PathBuf {
        let exe = |n: &str| if cfg!(windows) { format!("{n}.exe") } else { n.to_owned() };
        let java = dir.join(java_in).join(exe("java"));
        std::fs::create_dir_all(java.parent().unwrap()).unwrap();
        std::fs::write(&java, "").unwrap();
        if let Some(bin) = jcmd_in {
            std::fs::create_dir_all(dir.join(bin)).unwrap();
            std::fs::write(dir.join(bin).join(exe("jcmd")), "").unwrap();
        }
        java
    }

    fn process(pid: u32, exe: &Path, command_line: &str) -> RunProcess {
        RunProcess { pid, exe: exe.to_path_buf(), command_line: command_line.into() }
    }

    #[test]
    fn finds_the_jvm_that_records_into_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let java = jdk(dir.path(), "jdk/bin", Some("jdk/bin"));
        let file = dir.path().join("out").join("recording.jfr");
        let recording = format!("-XX:StartFlightRecording=name=openidea,filename={}", file.display());
        let processes = [
            process(10, Path::new("C:/Windows/System32/cmd.exe"), &format!("cmd /c java {recording} App")),
            process(11, &java, "java -cp x Child"),
            process(12, &java, &format!("java {recording} -cp x App")),
        ];
        assert_eq!(recording_jvm(&processes, &file).map(|p| p.pid), Some(12));
        // The path the frontend sends back has forward slashes.
        let sent = PathBuf::from(file.to_string_lossy().replace('\\', "/"));
        assert_eq!(recording_jvm(&processes, &sent).map(|p| p.pid), Some(12));
        // Another run's recording is not ours.
        assert!(recording_jvm(&processes, &dir.path().join("other.jfr")).is_none());
    }

    #[test]
    fn jcmd_comes_from_the_programs_jdk() {
        let dir = tempfile::tempdir().unwrap();
        let java = jdk(dir.path(), "jdk17/bin", Some("jdk17/bin"));
        assert_eq!(jcmd_of(&java).unwrap().parent().unwrap(), dir.path().join("jdk17/bin"));
        // JDK 8 runs `jre/bin/java`; its jcmd is in the JDK's `bin`.
        let java8 = jdk(dir.path(), "jdk8/jre/bin", Some("jdk8/bin"));
        assert_eq!(jcmd_of(&java8).unwrap().parent().unwrap(), dir.path().join("jdk8/bin"));
        // A JRE has no jcmd.
        assert!(jcmd_of(&jdk(dir.path(), "jre/bin", None)).is_none());
    }

    #[test]
    fn dumps_the_named_recording_into_the_profile_file() {
        let dir = tempfile::tempdir().unwrap();
        let java = jdk(dir.path(), "jdk/bin", Some("jdk/bin"));
        let file = dir.path().join("recording.jfr");
        std::fs::write(&file, "").unwrap();
        let processes = [process(42, &java, &format!("java -XX:StartFlightRecording=filename={} App", file.display()))];
        let mut seen = Vec::new();
        let result = dump_with(&processes, &file, |jcmd, args| {
            seen = args.to_vec();
            assert_eq!(jcmd.parent().unwrap(), dir.path().join("jdk/bin"));
            std::fs::write(&file, "FLR\0").unwrap();
            Ok("Dumped recording".into())
        });
        assert_eq!(result, Ok(()));
        assert_eq!(seen, ["42", "JFR.dump", "name=openidea", &format!("filename={}", file.display())]);
    }

    #[test]
    fn a_dump_that_fails_or_writes_nothing_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let java = jdk(dir.path(), "jdk/bin", Some("jdk/bin"));
        let file = dir.path().join("recording.jfr");
        std::fs::write(&file, "").unwrap();
        let processes = [process(42, &java, &format!("java -XX:StartFlightRecording=filename={} App", file.display()))];
        let err = dump_with(&processes, &file, |_, _| Err("Could not find recording".into())).unwrap_err();
        assert!(err.contains("Could not find"), "{err}");
        let err = dump_with(&processes, &file, |_, _| Ok(String::new())).unwrap_err();
        assert!(err.contains("no recording"), "{err}");
        // No jcmd: the run is ended without a dump.
        let jre = jdk(dir.path(), "jre/bin", None);
        let processes = [process(42, &jre, &format!("java -XX:StartFlightRecording=filename={} App", file.display()))];
        let err = dump_with(&processes, &file, |_, _| unreachable!()).unwrap_err();
        assert!(err.contains("no jcmd"), "{err}");
    }
}
