//! `JFR.dump` against a real JVM: the recording written before the JVM is killed opens like
//! one written on exit. Skipped without a JDK 11+ (`JAVA_HOME`, else `java` on `PATH`) that has `jcmd`.

use ide_profiler::{ProfileMode, ProfileSpec, RunProcess, collect, dump_jfr_before_stop};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const PROGRAM: &str = r#"
public class Spin {
    static long sink;
    public static void main(String[] args) {
        while (true) sink += spin(50_000);
    }
    static long spin(int n) {
        long x = 0;
        for (int i = 0; i < n; i++) x += (long) i * i % 7;
        return x;
    }
}
"#;

fn exe(name: &str) -> String {
    if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() }
}

fn java() -> Option<PathBuf> {
    let from_home = std::env::var_os("JAVA_HOME").map(|h| Path::new(&h).join("bin").join(exe("java")));
    let from_path = std::env::var_os("PATH")
        .and_then(|p| std::env::split_paths(&p).map(|d| d.join(exe("java"))).find(|j| j.is_file()));
    let java = from_home.filter(|j| j.is_file()).or(from_path)?;
    let java = std::fs::canonicalize(&java).unwrap_or(java);
    let java = PathBuf::from(java.to_string_lossy().trim_start_matches(r"\\?\"));
    java.with_file_name(exe("jcmd")).is_file().then_some(java)
}

#[test]
fn a_recording_dumped_before_the_jvm_is_killed_opens_like_one_written_on_exit() {
    let Some(java) = java() else {
        eprintln!("skipped: no JDK with jcmd");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("Spin.java");
    std::fs::write(&source, PROGRAM).unwrap();
    let file = dir.path().join("recording.jfr");
    let args = vec![
        format!("-XX:StartFlightRecording=name=openidea,settings=profile,dumponexit=true,filename={}", file.display()),
        source.to_string_lossy().into_owned(),
    ];
    let mut child =
        Command::new(&java).args(&args).stdout(Stdio::null()).stderr(Stdio::null()).spawn().expect("java starts");
    let process = RunProcess {
        pid: child.id(),
        exe: java.clone(),
        command_line: std::iter::once(java.to_string_lossy().into_owned()).chain(args).collect::<Vec<_>>().join(" "),
    };
    // The JVM answers once it has started, but the source launcher compiles `Spin` first, which
    // can take a while on a loaded machine: dump again until the recording has samples of it.
    let sent = PathBuf::from(dir.path().to_string_lossy().replace('\\', "/"));
    let spec = ProfileSpec::Jfr {
        dir: dir.path().to_path_buf().into(),
        root: dir.path().to_path_buf().into(),
        mode: ProfileMode::Cpu,
    };
    let deadline = Instant::now() + Duration::from_secs(60);
    let profile = loop {
        std::thread::sleep(Duration::from_millis(500));
        // As the frontend sends it back: `C:/a/b`.
        let dumped = dump_jfr_before_stop(std::slice::from_ref(&process), &sent);
        let profile = dumped.as_ref().ok().and_then(|_| collect(&spec).ok());
        if profile.as_ref().is_some_and(|p| p.frames.iter().any(|f| f.name == "Spin.spin")) || Instant::now() > deadline
        {
            break profile.ok_or(dumped);
        }
    };
    // Killed, as Stop on Windows ends it: nothing more is written on exit.
    let _ = child.kill();
    let _ = child.wait();
    let profile = profile.map_err(|e| format!("{e:?}")).expect("the JVM wrote a recording that opens");
    assert_eq!(profile.profiler, "JFR");
    assert!(profile.total > 0.0);
    assert!(profile.frames.iter().any(|f| f.name == "Spin.spin"), "{:?}", profile.frames);
}
