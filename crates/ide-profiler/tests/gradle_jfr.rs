//! Profiling a Gradle run on a real Gradle: the JVMs of the `JavaExec` tasks record with JFR,
//! one recording each, with the configuration cache stored and then reused. Needs `JAVA_HOME` and
//! Gradle (`OPENIDEA_TEST_GRADLE`, else `gradle` on the search path); skipped without them.

use ide_profiler::{ProfileMode, ProfilePrepared, collect, prepare};
use ide_run::RunConfig;
use std::path::{Path, PathBuf};
use std::process::Command;

fn gradle() -> Option<PathBuf> {
    std::env::var_os("JAVA_HOME")?;
    std::env::var_os("OPENIDEA_TEST_GRADLE")
        .map(PathBuf::from)
        .or_else(|| ide_core::process::find_executable("gradle", &ide_core::tool_path::search_path()))
}

/// A program that spins for a second in `<package>.Main.spin`.
fn main_class(package: &str) -> String {
    format!(
        "package {package};
public class Main {{
    static long sink;
    public static void main(String[] args) {{
        long end = System.nanoTime() + 1_500_000_000L;
        while (System.nanoTime() < end) sink += spin(20_000);
    }}
    static long spin(int n) {{
        long x = 0;
        for (int i = 0; i < n; i++) x += (long) i * i % 7;
        return x;
    }}
}}
"
    )
}

fn write(root: &Path, files: &[(&str, &str)]) {
    for (rel, text) in files {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
}

fn config(gradle: &Path, root: &Path, tasks: &[&str]) -> RunConfig {
    // A daemon inherits the output pipes on Windows, where reading them to the end waits for it to exit.
    let mut args = vec!["--no-daemon".to_owned(), "--console=plain".to_owned(), "--configuration-cache".to_owned()];
    args.extend(tasks.iter().map(|t| t.to_string()));
    RunConfig {
        id: "gradle:task".into(),
        name: "run".into(),
        kind: "gradle".into(),
        command: gradle.to_string_lossy().into_owned(),
        args,
        cwd: Some(root.to_path_buf().into()),
        env: Default::default(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    }
}

#[test]
fn each_java_exec_task_records_and_the_profile_merges_them() {
    let Some(gradle) = gradle() else {
        eprintln!("skipped: no JAVA_HOME or Gradle");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("build");
    let app = "plugins { id 'application' }\napplication { mainClass = 'a.Main' }\n";
    let lib = "plugins { id 'application' }\napplication { mainClass = 'b.Main' }\n";
    let (a, b) = (main_class("a"), main_class("b"));
    write(
        &root,
        &[
            ("settings.gradle", "rootProject.name = 'demo'\ninclude 'app', 'lib'\n"),
            ("app/build.gradle", app),
            ("app/src/main/java/a/Main.java", &a),
            ("lib/build.gradle", lib),
            ("lib/src/main/java/b/Main.java", &b),
        ],
    );
    let out = dir.path().join("profile");
    let ProfilePrepared::Ready { launch, spec, .. } =
        prepare(&root, &config(&gradle, &root, &[":app:run", ":lib:run"]), &out, ProfileMode::Cpu, "auto")
    else {
        panic!("a Gradle run is profiled");
    };
    for attempt in ["stores", "reuses"] {
        for f in std::fs::read_dir(&out).unwrap().flatten().filter(|f| f.path().extension().is_some_and(|e| e == "jfr"))
        {
            std::fs::remove_file(f.path()).unwrap();
        }
        let run = Command::new(&launch.command).args(&launch.args).current_dir(&root).output().unwrap();
        let text = format!("{}{}", String::from_utf8_lossy(&run.stdout), String::from_utf8_lossy(&run.stderr));
        assert!(run.status.success(), "{text}");
        let cache =
            if attempt == "stores" { "Configuration cache entry stored" } else { "Reusing configuration cache" };
        assert!(text.contains(cache), "the build {attempt} the configuration cache:\n{text}");

        // One recording per task; none from Gradle's own JVMs.
        let mut names: Vec<String> = std::fs::read_dir(&out)
            .unwrap()
            .flatten()
            .map(|f| f.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".jfr"))
            .collect();
        names.sort();
        assert_eq!(names, ["app_run.jfr", "lib_run.jfr"]);
        let profile = collect(&spec).unwrap();
        assert_eq!(profile.profiler, "JFR");
        for spin in ["a.Main.spin", "b.Main.spin"] {
            let frame = profile.frames.iter().find(|f| f.name == spin).unwrap_or_else(|| panic!("no {spin}"));
            assert!(frame.file.as_ref().is_some_and(|f| f.ends_with("Main.java")), "{frame:?}");
        }
    }
}
