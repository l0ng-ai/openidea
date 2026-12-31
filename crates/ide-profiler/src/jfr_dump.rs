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

/// A process of this machine.
#[derive(Clone, Debug)]
pub struct RunProcess {
    pub pid: u32,
    /// The executable's path.
    pub exe: PathBuf,
    /// The command line, arguments joined by spaces.
    pub command_line: String,
}

/// The JVMs that record into a file in the profile's `dir`, with that file: the run's program,
/// or the JVMs a Gradle build forks (children of its daemon, not of the run). The directory is
/// new for each profile, so no other JVM names it; launchers (`cmd`, wrapper scripts) are no JVMs.
fn recording_jvms<'a>(processes: &'a [RunProcess], dir: &Path) -> Vec<(&'a RunProcess, PathBuf)> {
    let dir = comparable(&dir.to_string_lossy());
    let dir = dir.trim_end_matches('/');
    processes
        .iter()
        .filter(|p| {
            let stem = p.exe.file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
            matches!(stem.as_str(), "java" | "javaw")
                && comparable(&p.command_line).contains("-xx:startflightrecording")
        })
        .filter_map(|p| {
            let file = recording_file(&p.command_line)?;
            let parent = comparable(&file.parent()?.to_string_lossy());
            (parent.trim_end_matches('/') == dir).then_some((p, file))
        })
        .collect()
}

/// The `filename=` of `-XX:StartFlightRecording` on a command line. The profiler names every
/// recording `*.jfr` and a path with a comma is refused, so the name ends at the first `.jfr`.
fn recording_file(command_line: &str) -> Option<PathBuf> {
    let start = command_line.find("-XX:StartFlightRecording")?;
    let options = &command_line[start..];
    let at = options.find("filename=")? + "filename=".len();
    let end = options[at..].find(".jfr")? + at + ".jfr".len();
    Some(PathBuf::from(&options[at..end]))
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

/// Asks every JVM among `processes` that records into the profile's `dir` to write its
/// recording now; returns how many did. Blocking: call from a blocking thread.
pub fn dump_jfr_before_stop(processes: &[RunProcess], dir: &Path) -> Result<usize, String> {
    dump_with(processes, dir, |jcmd, args| run_jcmd(jcmd, args, JFR_DUMP_TIMEOUT))
}

fn dump_with(
    processes: &[RunProcess],
    dir: &Path,
    mut run: impl FnMut(&Path, &[String]) -> Result<String, String>,
) -> Result<usize, String> {
    let jvms = recording_jvms(processes, dir);
    if jvms.is_empty() {
        return Err("no JVM records with JFR into the profile".into());
    }
    let mut dumped = 0;
    let mut last_error = String::new();
    for (jvm, file) in jvms {
        let result = jcmd_of(&jvm.exe)
            .ok_or_else(|| format!("no jcmd beside {}", jvm.exe.display()))
            .and_then(|jcmd| run(&jcmd, &dump_args(jvm.pid, &file)))
            // The JVM creates the file when the recording starts: only content shows the dump worked.
            .and_then(|_| match std::fs::metadata(&file) {
                Ok(m) if m.len() > 0 => Ok(()),
                _ => Err(format!("jcmd wrote no recording into {}", file.display())),
            });
        match result {
            Ok(()) => dumped += 1,
            Err(e) => last_error = e,
        }
    }
    if dumped == 0 { Err(last_error) } else { Ok(dumped) }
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

    fn recording(file: &Path) -> String {
        format!("-XX:StartFlightRecording=name=openidea,settings=profile,dumponexit=true,filename={}", file.display())
    }

    #[test]
    fn finds_the_jvms_that_record_into_the_profile() {
        let dir = tempfile::tempdir().unwrap();
        let java = jdk(dir.path(), "jdk/bin", Some("jdk/bin"));
        let out = dir.path().join("profiles").join("1");
        let app = out.join("recording.jfr");
        let client = out.join("runClient.jfr");
        let processes = [
            process(10, Path::new("C:/Windows/System32/cmd.exe"), &format!("cmd /c java {} App", recording(&app))),
            process(11, &java, "java -cp x Child"),
            process(12, &java, &format!("java {} -cp x App", recording(&app))),
            // A Gradle task's JVM: the option quoted, as Gradle passes an argument with spaces.
            process(
                13,
                &java,
                &format!("java \"{}\" -XX:FlightRecorderOptions=stackdepth=512 Main", recording(&client)),
            ),
            // Another profile's JVM.
            process(14, &java, &format!("java {} App", recording(&dir.path().join("profiles/2/recording.jfr")))),
        ];
        let found =
            |dir: &Path| recording_jvms(&processes, dir).into_iter().map(|(p, f)| (p.pid, f)).collect::<Vec<_>>();
        assert_eq!(found(&out), [(12, app.clone()), (13, client.clone())]);
        // The path the frontend sends back has forward slashes.
        assert_eq!(found(&PathBuf::from(out.to_string_lossy().replace('\\', "/"))).len(), 2);
        assert!(found(&dir.path().join("profiles")).is_empty());
    }

    #[test]
    fn reads_the_recording_file_from_the_option() {
        let line = r#"C:\jdk\bin\java.exe "-XX:StartFlightRecording=name=openidea,filename=C:\My Files\p\app_run.jfr" -cp a.jar Main"#;
        assert_eq!(recording_file(line), Some(PathBuf::from(r"C:\My Files\p\app_run.jfr")));
        assert_eq!(recording_file("java -XX:StartFlightRecording=settings=profile Main"), None);
        assert_eq!(recording_file("java -Dfilename=x.jfr Main"), None);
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
    fn dumps_each_recording_into_its_own_file() {
        let dir = tempfile::tempdir().unwrap();
        let java = jdk(dir.path(), "jdk/bin", Some("jdk/bin"));
        let (a, b) = (dir.path().join("recording.jfr"), dir.path().join("run.jfr"));
        std::fs::write(&a, "").unwrap();
        std::fs::write(&b, "").unwrap();
        let processes = [
            process(42, &java, &format!("java {} App", recording(&a))),
            process(43, &java, &format!("java {} B", recording(&b))),
        ];
        let mut seen = Vec::new();
        let result = dump_with(&processes, dir.path(), |jcmd, args| {
            assert_eq!(jcmd.parent().unwrap(), dir.path().join("jdk/bin"));
            std::fs::write(args[3].trim_start_matches("filename="), "FLR\0").unwrap();
            seen.push(args.to_vec());
            Ok("Dumped recording".into())
        });
        assert_eq!(result, Ok(2));
        assert_eq!(seen[0], ["42", "JFR.dump", "name=openidea", &format!("filename={}", a.display())]);
        assert_eq!(seen[1][3], format!("filename={}", b.display()));
    }

    #[test]
    fn a_dump_that_fails_or_writes_nothing_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let java = jdk(dir.path(), "jdk/bin", Some("jdk/bin"));
        let file = dir.path().join("recording.jfr");
        std::fs::write(&file, "").unwrap();
        let processes = [process(42, &java, &format!("java {} App", recording(&file)))];
        let err = dump_with(&processes, dir.path(), |_, _| Err("Could not find recording".into())).unwrap_err();
        assert!(err.contains("Could not find"), "{err}");
        let err = dump_with(&processes, dir.path(), |_, _| Ok(String::new())).unwrap_err();
        assert!(err.contains("no recording"), "{err}");
        // No jcmd: the run is ended without a dump.
        let jre = jdk(dir.path(), "jre/bin", None);
        let processes = [process(42, &jre, &format!("java {} App", recording(&file)))];
        let err = dump_with(&processes, dir.path(), |_, _| unreachable!()).unwrap_err();
        assert!(err.contains("no jcmd"), "{err}");
        assert!(dump_with(&[], dir.path(), |_, _| unreachable!()).unwrap_err().contains("no JVM"));
    }
}
