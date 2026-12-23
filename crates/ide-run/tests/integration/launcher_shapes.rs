use ide_run::launchers::{LaunchedTarget, ProcessView, WalkState, launched_target};
use ide_run::{ProcessManager, StartOptions, detect};
use ide_workspace::memory::{ProcessTable, exe_path};
use std::fs;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn installed(tool: &str) -> bool {
    let available = ide_core::process::find_executable(tool, &std::env::var_os("PATH").unwrap_or_default()).is_some();
    if !available {
        println!("Skipping {tool}, missing from PATH");
    }
    available
}

fn check(tool: &str, kind: &str, task: &str, exe: &str, files: &[(&str, &str)]) {
    if !installed(tool) {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(dir.path()).unwrap();
    for (name, text) in files {
        let file = root.join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }
    let mut config = detect(&root)
        .into_iter()
        .find(|c| c.kind == kind && c.args.first().is_some_and(|a| a == task))
        .unwrap_or_else(|| panic!("no {tool} run detected"));
    if tool == "cargo" {
        config.env.insert("CARGO_TARGET_DIR".into(), root.join("target").to_string_lossy().into_owned());
    }
    let pm = ProcessManager::new();
    let info = pm.start(&root, &config, &StartOptions::default(), Arc::new(|_| {}), Box::new(|_| {})).unwrap();
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut matched = false;
    let mut state = WalkState::default();
    while Instant::now() < deadline {
        let Some((pid, launch)) = pm.measured(info.id) else { break };
        let table = ProcessTable::snapshot();
        let target = launched_target(&ProcessView::new(&table, &exe_path), pid, &launch, &mut state);
        println!("{tool} {target:?}\npid ppid name exe");
        for p in table.tree(pid) {
            if let Some(row) = table.get(p) {
                println!("{p} {} {} {}", row.ppid, row.name, exe_path(p).unwrap_or_default().display());
            }
        }
        match target {
            LaunchedTarget::Unsupported => {
                matched = tool == "gradle";
                break;
            }
            LaunchedTarget::Process(p) => {
                let actual = fs::read_to_string(root.join("app.pid")).ok().and_then(|s| s.trim().parse::<u32>().ok());
                if let Some(actual) = actual {
                    matched = actual == p
                        && exe_path(p)
                            .is_some_and(|path| path.file_stem().is_some_and(|s| s.eq_ignore_ascii_case(exe)));
                    break;
                }
            }
            _ => {}
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    pm.stop(info.id).unwrap();
    let stopped = Instant::now() + Duration::from_secs(10);
    while pm.pid(info.id).is_some() && Instant::now() < stopped {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(pm.pid(info.id).is_none(), "{tool} did not stop");
    assert!(matched, "{tool} did not identify the running program");
}

#[test]
#[ignore = "runs a local Rust project"]
fn cargo() {
    check(
        "cargo",
        "cargo",
        "run",
        "probe",
        &[
            ("Cargo.toml", "[package]\nname = \"probe\"\nversion = \"0.1.0\"\n"),
            (
                "src/main.rs",
                r#"
fn main() {
    std::fs::write("app.pid", std::process::id().to_string()).unwrap();
    let wait = || std::thread::sleep(std::time::Duration::from_secs(20));
    for _ in 0..3 { std::thread::spawn(wait); }
    wait();
}"#,
            ),
        ],
    );
}

fn npm_script(package: &str) {
    check(
        "npm",
        "npm",
        "run",
        "node",
        &[
            ("package.json", package),
            ("app.js", "require('fs').writeFileSync('app.pid', String(process.pid)); setTimeout(() => {}, 20000);"),
        ],
    );
}

#[test]
#[ignore = "runs a local npm project"]
fn npm() {
    npm_script(r#"{"name":"probe","scripts":{"start":"node app.js && echo done"}}"#);
}

#[test]
#[ignore = "runs a local npm project"]
fn npm_single_command() {
    npm_script(r#"{"name":"probe","scripts":{"start":"node app.js"}}"#);
}

#[test]
#[ignore = "runs a local Go project"]
fn go() {
    check(
        "go",
        "go",
        "run",
        "probe",
        &[
            ("go.mod", "module probe\n\ngo 1.18\n"),
            (
                "main.go",
                r#"package main
import ("os"; "strconv"; "time")
func main() {
    os.WriteFile("app.pid", []byte(strconv.Itoa(os.Getpid())), 0600)
    time.Sleep(20*time.Second)
}"#,
            ),
        ],
    );
}

#[test]
#[ignore = "runs a local .NET project"]
fn dotnet() {
    if !installed("dotnet") {
        return;
    }
    let version = std::process::Command::new("dotnet").arg("--version").output().unwrap();
    let major: u32 = std::str::from_utf8(&version.stdout).unwrap().trim().split('.').next().unwrap().parse().unwrap();
    check(
        "dotnet",
        "dotnet",
        "run",
        "probe",
        &[
            (
                "probe.csproj",
                &format!(
                    r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup>
<OutputType>Exe</OutputType><TargetFramework>net{major}.0</TargetFramework>
</PropertyGroup></Project>"#
                ),
            ),
            (
                "Program.cs",
                r#"using System.Threading;
System.IO.File.WriteAllText("app.pid", System.Environment.ProcessId.ToString());
for (int i = 0; i < 3; i++) new Thread(() => Thread.Sleep(20000)).Start();
Thread.Sleep(20000);"#,
            ),
        ],
    );
}

const JAVA: &str = r#"public class Probe {
    public static void main(String[] args) throws Exception {
        java.nio.file.Files.writeString(java.nio.file.Path.of("app.pid"), Long.toString(ProcessHandle.current().pid()));
        for (int i = 0; i < 3; i++) new Thread(() -> java.util.concurrent.locks.LockSupport.parkNanos(20000000000L)).start();
        Thread.sleep(20000);
    }
}"#;

#[test]
#[ignore = "runs a Spring Boot Maven goal"]
fn mvn() {
    check(
        "mvn",
        "maven",
        "spring-boot:run",
        "java",
        &[
            (
                "pom.xml",
                r#"<project><modelVersion>4.0.0</modelVersion>
<groupId>test</groupId><artifactId>probe</artifactId><version>1</version>
<properties><maven.compiler.source>17</maven.compiler.source><maven.compiler.target>17</maven.compiler.target></properties>
<build><plugins><plugin><groupId>org.springframework.boot</groupId>
<artifactId>spring-boot-maven-plugin</artifactId><version>3.2.0</version>
</plugin></plugins></build></project>"#,
            ),
            ("src/main/java/Probe.java", JAVA),
        ],
    );
}

#[test]
#[ignore = "starts a Gradle application"]
fn gradle() {
    check(
        "gradle",
        "gradle",
        "run",
        "java",
        &[
            ("build.gradle", "plugins { id 'application' }\napplication { mainClass = 'Probe' }\n"),
            ("src/main/java/Probe.java", JAVA),
        ],
    );
}
