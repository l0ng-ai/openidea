//! The init scripts of Gradle run, debug and test launches on a real Gradle, with and without
//! Isolated Projects (#8261). Needs `JAVA_HOME` and Gradle (`OPENIDEA_TEST_GRADLE`, else
//! `gradle` on the search path); skipped without them, like ide-build's Gradle tests.
use std::path::{Path, PathBuf};
use std::process::Command;

const RUN: &str = include_str!("../../../../src/features/run/gradleRun.gradle");
const BOOT: &str = include_str!("../../../../src/features/run/gradleBoot.gradle");
const TESTS: &str = include_str!("../../../../src/features/run/gradleTests.gradle");

const MAIN: &str = r#"package a;
public class Main {
    public static void main(String[] args) {
        String token = "";
        for (String a : java.lang.management.ManagementFactory.getRuntimeMXBean().getInputArguments())
            if (a.startsWith("-Dopenidea.")) token += " " + a;
        System.out.println("APP " + String.join(",", args) + " enc=" + System.getProperty("file.encoding") + " vm=" + System.getProperty("openidea.vm") + token);
    }
}
"#;

const TEST: &str = r#"package l;
class LTest {
    @org.junit.jupiter.api.Test
    void ok() {
        System.out.println("TEST vm=" + System.getProperty("openidea.vm") + " late=" + System.getProperty("openidea.late"));
    }
}
"#;

const JUNIT: &str = "org.junit.jupiter:junit-jupiter:5.11.0";

fn gradle() -> Option<PathBuf> {
    std::env::var_os("JAVA_HOME")?;
    std::env::var_os("OPENIDEA_TEST_GRADLE")
        .map(PathBuf::from)
        .or_else(|| ide_core::process::find_executable("gradle", &ide_core::tool_path::search_path()))
}

fn write(root: &Path, files: &[(&str, &str)]) {
    for (rel, text) in files {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
}

/// Runs `tasks` with every init script; the output, or the failure with it.
fn run(gradle: &Path, root: &Path, tasks: &[&str]) -> Result<String, String> {
    let scripts = root.parent().unwrap().join("scripts");
    let mut args = vec!["--console=plain".to_owned()];
    for name in ["jvm", "encoding", "run", "boot", "tests"] {
        args.extend(["--init-script".to_owned(), scripts.join(format!("{name}.init.gradle")).display().to_string()]);
    }
    args.extend(
        [
            "-Dopenidea.run.project=:app",
            "-Dopenidea.run.main=a.Main",
            r#"-Dopenidea.run.args=["openidea"]"#,
            "-Dopenidea.run.token=t1",
        ]
        .map(String::from),
    );
    args.extend(tasks.iter().map(|t| t.to_string()));
    let out = Command::new(gradle).args(&args).current_dir(root).output().unwrap();
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if out.status.success() { Ok(text) } else { Err(text) }
}

/// The test-events script reported the test, with its output, from a test JVM given the VM options.
fn assert_test_events(out: &str) {
    for event in [
        "##teamcity[testStarted name='ok()' className='l.LTest'",
        "##teamcity[testStdOut name='ok()' className='l.LTest' reportName='ok()' out='TEST vm=1",
        "##teamcity[testFinished name='ok()' className='l.LTest'",
    ] {
        assert!(out.contains(event), "no `{event}`:\n{out}");
    }
}

fn app_line<'a>(out: &'a str, arg: &str) -> &'a str {
    let prefix = format!("APP {arg} ");
    out.lines().find(|l| l.starts_with(&prefix)).unwrap_or_else(|| panic!("no `{prefix}` line:\n{out}"))
}

/// Gradle's version, as (major, minor).
fn version(gradle: &Path) -> (u32, u32) {
    let out = Command::new(gradle).arg("--version").output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    let v = text.lines().find_map(|l| l.strip_prefix("Gradle ")).expect("a `Gradle x.y` line");
    let mut parts = v.trim().split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    (parts.next().unwrap(), parts.next().unwrap_or(0))
}

#[test]
fn run_debug_and_test_scripts_configure_each_project() {
    let Some(gradle) = gradle() else {
        eprintln!("skipped: needs JAVA_HOME and gradle (OPENIDEA_TEST_GRADLE)");
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let jvm = ide_run::gradle_jvm::init_script(&["-Dopenidea.vm=1".to_owned()]);
    write(
        &base,
        &[
            ("scripts/jvm.init.gradle", &jvm),
            ("scripts/encoding.init.gradle", ide_core::output_encoding::GRADLE_FILE_ENCODING_SCRIPT),
            ("scripts/run.init.gradle", RUN),
            ("scripts/boot.init.gradle", BOOT),
            ("scripts/tests.init.gradle", TESTS),
        ],
    );

    // Without Isolated Projects, in the Groovy DSL: the build's own setting still wins over the
    // scripts' UTF-8 default, also when the root configures its subprojects.
    let plain = base.join("plain");
    write(
        &plain,
        &[
            ("gradle.properties", "org.gradle.daemon=false\n"),
            ("settings.gradle", "rootProject.name = 'plain'\ninclude 'app', 'lib'\n"),
            (
                "build.gradle",
                "subprojects { tasks.withType(JavaExec).configureEach { defaultCharacterEncoding = 'ISO-8859-1' } }\n",
            ),
            (
                "app/build.gradle",
                "plugins { id 'application' }\napplication { mainClass = 'a.Main' }\ntasks.named('run') { args 'run' }\n\
                 tasks.register('bootRun', JavaExec) { mainClass = 'a.Main'; classpath = sourceSets.main.runtimeClasspath; args 'boot' }\n",
            ),
            ("app/src/main/java/a/Main.java", MAIN),
            (
                "lib/build.gradle",
                &format!(
                    "plugins {{ id 'java' }}\nrepositories {{ mavenCentral() }}\n\
                     dependencies {{ testImplementation '{JUNIT}'; testRuntimeOnly 'org.junit.platform:junit-platform-launcher' }}\n\
                     test {{ useJUnitPlatform() }}\n"
                ),
            ),
            ("lib/src/test/java/l/LTest.java", TEST),
        ],
    );
    let out = run(&gradle, &plain, &[":app:run", ":app:bootRun", ":app:openideaRun", ":lib:test"]).unwrap();
    assert_eq!(app_line(&out, "run"), "APP run enc=ISO-8859-1 vm=1 -Dopenidea.vm=1");
    assert_eq!(app_line(&out, "boot"), "APP boot enc=ISO-8859-1 vm=1 -Dopenidea.run.token=t1 -Dopenidea.vm=1");
    assert_eq!(app_line(&out, "openidea"), "APP openidea enc=ISO-8859-1 vm=1 -Dopenidea.run.token=t1 -Dopenidea.vm=1");
    assert_test_events(&out);

    // With Isolated Projects, in the Kotlin DSL, on a configuration cache miss and then a hit.
    let isolated = base.join("isolated");
    write(
        &isolated,
        &[
            (
                "gradle.properties",
                "org.gradle.daemon=false\norg.gradle.configuration-cache=true\n\
                 org.gradle.isolated-projects=true\norg.gradle.unsafe.isolated-projects=true\n",
            ),
            ("settings.gradle.kts", "rootProject.name = \"isolated\"\ninclude(\"app\", \"lib\")\n"),
            ("build.gradle.kts", ""),
            (
                "app/build.gradle.kts",
                "plugins { application }\napplication { mainClass.set(\"a.Main\") }\n\
                 tasks.named<JavaExec>(\"run\") { args(\"run\"); defaultCharacterEncoding = \"ISO-8859-1\"; jvmArgs(\"-Dopenidea.vm=build\") }\n\
                 tasks.register<JavaExec>(\"bootRun\") { mainClass.set(\"a.Main\"); classpath = sourceSets[\"main\"].runtimeClasspath; args(\"boot\") }\n\
                 afterEvaluate { tasks.named<JavaExec>(\"bootRun\") { setJvmArgs(listOf(\"-Dopenidea.late=1\")) } }\n",
            ),
            ("app/src/main/java/a/Main.java", MAIN),
            (
                "lib/build.gradle.kts",
                &format!(
                    "plugins {{ java }}\nrepositories {{ mavenCentral() }}\n\
                     dependencies {{ testImplementation(\"{JUNIT}\"); testRuntimeOnly(\"org.junit.platform:junit-platform-launcher\") }}\n\
                     tasks.test {{ useJUnitPlatform() }}\n\
                     afterEvaluate {{ tasks.named<Test>(\"test\") {{ systemProperty(\"openidea.late\", \"1\") }} }}\n"
                ),
            ),
            ("lib/src/test/java/l/LTest.java", TEST),
        ],
    );
    let tasks = [":app:run", ":app:bootRun", ":app:openideaRun", ":lib:test"];
    if version(&gradle) < (8, 8) {
        // Before Gradle 8.8 the scripts keep reading every project, as the build above checked.
        return;
    }
    for pass in ["miss", "hit"] {
        let out = run(&gradle, &isolated, &tasks).unwrap_or_else(|e| panic!("cache {pass}:\n{e}"));
        assert_eq!(out.contains("Reusing configuration cache."), pass == "hit", "{out}");
        // The build's own charset and VM option win over the scripts' values.
        let run = app_line(&out, "run");
        assert!(run.starts_with("APP run enc=ISO-8859-1 vm=build "), "{run}");
        // The token comes after the build's own `afterEvaluate`, which replaced the JVM arguments.
        assert_eq!(app_line(&out, "boot"), "APP boot enc=UTF-8 vm=null -Dopenidea.late=1 -Dopenidea.run.token=t1");
        assert_eq!(app_line(&out, "openidea"), "APP openidea enc=UTF-8 vm=1 -Dopenidea.run.token=t1 -Dopenidea.vm=1");
        // Test tasks always run, also on a cache hit.
        assert_test_events(&out);
        // The test task the build configures in its own `afterEvaluate` ran with that setting.
        assert!(out.contains("out='TEST vm=1 late=1"), "{out}");
    }
}

/// The output of an application run by a Gradle whose JVM has a legacy default charset (#12426).
/// GB18030 stands in for the GBK of a Chinese Windows: other JDKs start with it too.
#[test]
fn utf8_output_survives_a_gradle_jvm_in_a_legacy_charset() {
    let Some(gradle) = gradle() else {
        eprintln!("skipped: needs JAVA_HOME and gradle (OPENIDEA_TEST_GRADLE)");
        return;
    };
    const LINES: [&str; 5] = ["测试乱码，不传参版！", "测试乱码，拼接版！你好", "输入：你好", "🎉 好", "plain"];
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let main = format!(
        "package a;\npublic class Main {{\n    public static void main(String[] args) throws Exception {{\n        \
         java.io.PrintStream out = new java.io.PrintStream(args.length > 0 ? System.err : System.out, true, \"UTF-8\");\n        \
         for (String line : new String[] {{ {} }}) {{\n            \
             out.print(line.substring(0, 2)); out.flush(); Thread.sleep(50); out.println(line.substring(2));\n        }}\n    }}\n}}\n",
        LINES.map(|l| format!("{l:?}")).join(", ")
    );
    write(
        &base,
        &[
            ("encoding.init.gradle", ide_core::output_encoding::GRADLE_FILE_ENCODING_SCRIPT),
            (
                "app/gradle.properties",
                "org.gradle.daemon=false\norg.gradle.jvmargs=-Dfile.encoding=GB18030\n\
                 org.gradle.configuration-cache=true\n",
            ),
            ("app/settings.gradle", "rootProject.name = 'app'\n"),
            (
                "app/build.gradle",
                "plugins { id 'java' }\ncompileJava { options.encoding = 'UTF-8' }\n\
                 tasks.withType(JavaExec).configureEach { mainClass = 'a.Main'; classpath = sourceSets.main.runtimeClasspath }\n\
                 tasks.register('out', JavaExec)\ntasks.register('err', JavaExec) { args 'err' }\n",
            ),
            ("app/src/main/java/a/Main.java", &main),
        ],
    );
    for task in ["out", "err", "err"] {
        let out = Command::new(&gradle)
            .args(["--console=plain", "--init-script"])
            .arg(base.join("encoding.init.gradle"))
            .arg(task)
            .env("GRADLE_OPTS", "-Dfile.encoding=GB18030")
            .current_dir(base.join("app"))
            .output()
            .unwrap();
        let bytes = if task == "out" { &out.stdout } else { &out.stderr };
        // As the Run console does: line by line, the legacy charset where a line isn't UTF-8.
        let text: Vec<String> = bytes
            .split(|b| *b == b'\n')
            .map(|l| match std::str::from_utf8(l) {
                Ok(l) => l.trim_end().to_owned(),
                Err(_) => encoding_rs::GB18030.decode(l).0.trim_end().to_owned(),
            })
            .collect();
        assert!(out.status.success(), "{text:?}\n{}", String::from_utf8_lossy(&out.stderr));
        for line in LINES {
            assert!(text.iter().any(|l| l == line), "no `{line}` from `{task}`: {text:?}");
        }
    }
}
