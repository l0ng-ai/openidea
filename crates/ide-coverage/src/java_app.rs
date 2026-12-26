//! Coverage of a Java application (`java -cp … Main`): the JaCoCo agent records the project's
//! classes into an execution data file the JVM writes when it exits, then JaCoCo's command line
//! tool turns it into an XML report against the class folders on the launch's classpath, or
//! the project's classes in the JAR it starts (`java -jar`).

use crate::plan::{ready, unsupported};
use crate::{Accumulator, CoveragePrepared, CoverageReportSpec, CoverageSuite, jacoco, jar_app};
use ide_core::{IdeError, IdeResult, IpcPath};
use ide_run::{RunConfig, java_agent, java_cmdline};
use std::path::{Path, PathBuf};
use std::process::Command;

/// Longest `includes` list put on the command line.
const MAX_INCLUDES: usize = 4096;
const MAX_PACKAGE_DEPTH: usize = 32;

/// JaCoCo's jars, downloaded by the caller.
pub struct JacocoJars {
    pub agent: PathBuf,
    pub cli: PathBuf,
}

/// Whether [`prepare_java`] covers this configuration: a main class or JAR started by the IDE.
pub fn is_java_application(config: &RunConfig) -> bool {
    matches!(config.kind.as_str(), "application" | "spring-boot" | "jar-application") && !config.is_test
}

/// `config`, whose classpath and `java` are resolved, with the agent. `sources` are the
/// project's source roots, those of the launched module first; `out` is an empty directory.
pub fn prepare_java(
    root: &Path,
    config: &RunConfig,
    out: &Path,
    jars: &JacocoJars,
    sources: Vec<PathBuf>,
) -> CoveragePrepared {
    let dir = ide_run::wrap::run_dir(root, config);
    let exec = out.join("jacoco.exec");
    let from_jar = config.kind == "jar-application";
    let entries = if from_jar {
        let Some(jar) = jar_app::path(&config.args, &dir) else {
            return unsupported("The configuration does not name a JAR.");
        };
        let unpacked = staged_classes(&exec);
        if let Err(e) = jar_app::unpack(&jar, &sources, &unpacked) {
            return unsupported(format!("Cannot read the classes of {}: {e}", jar.display()));
        }
        vec![unpacked]
    } else {
        java_cmdline::launch_paths(&config.args, &dir, cfg!(windows))
    };
    let mut classes = Vec::new();
    let mut includes = Vec::new();
    for entry in entries.into_iter().flat_map(class_roots) {
        let found = includes.len();
        packages(&entry, &mut Vec::new(), &mut includes);
        if includes.len() > found {
            classes.push(IpcPath::from(entry));
        }
    }
    if classes.is_empty() {
        return unsupported(if from_jar {
            "The JAR has no classes of the project's source folders."
        } else {
            "The classpath has no folder with compiled classes of the project."
        });
    }
    let exec_name = exec.to_string_lossy();
    // The agent splits its options at commas and the names from the values at `=`.
    if exec_name.contains([',', '=']) {
        return unsupported(format!("The JaCoCo agent cannot write to a path with a comma or '=': {exec_name}"));
    }
    includes.sort();
    includes.dedup();
    let includes = includes.join(":");
    let mut options = format!("destfile={exec_name}");
    // Without the list the agent also records libraries, which the report leaves out.
    if includes.len() <= MAX_INCLUDES {
        options.push_str(&format!(",includes={includes}"));
    }
    let mut args = config.args.clone();
    java_agent::add_to_args(&mut args, &[java_agent::option(&jars.agent, Some(&options))]);
    let report = CoverageReportSpec::JacocoExec {
        java: config.command.clone(),
        cli: jars.cli.clone().into(),
        exec: exec.into(),
        classes,
        sources: sources.into_iter().map(Into::into).collect(),
    };
    ready("JaCoCo", config, config.command.clone(), args, report)
}

/// The class folders of a classpath or module path entry: a module path may name a folder
/// with one folder per module.
fn class_roots(entry: PathBuf) -> Vec<PathBuf> {
    let children = std::fs::read_dir(&entry).into_iter().flatten().flatten().map(|e| e.path());
    let mut modules: Vec<PathBuf> = children.filter(|dir| dir.join("module-info.class").is_file()).collect();
    if modules.is_empty() {
        return vec![entry];
    }
    modules.sort();
    modules
}

/// Whether a folder in a class folder is a package: not `META-INF`.
fn is_package(name: &str) -> bool {
    !name.contains(['-', '.'])
}

/// JaCoCo patterns of the topmost packages with classes below the class folder `dir`:
/// `com.example.*`, which has the subpackages too, or a class of the default package by name.
fn packages(dir: &Path, package: &mut Vec<String>, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut folders = Vec::new();
    let mut has_classes = false;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(class) = name.strip_suffix(".class") {
            has_classes = true;
            if package.is_empty() && class != "module-info" {
                out.push(class.to_owned());
            }
        } else if is_package(&name) && entry.path().is_dir() {
            folders.push(name);
        }
    }
    if has_classes && !package.is_empty() {
        out.push(format!("{}.*", package.join(".")));
        return;
    }
    if package.len() >= MAX_PACKAGE_DEPTH {
        return;
    }
    for name in folders {
        let folder = dir.join(&name);
        package.push(name);
        packages(&folder, package, out);
        package.pop();
    }
}

/// The folder the classes of the run writing `exec` are put together in; those of a JAR already are.
fn staged_classes(exec: &Path) -> PathBuf {
    exec.with_extension("classes")
}

/// Puts the classes of the class folder `dir` into `to`, keeping those already there: of two
/// classes with one name the JVM loads the first on the classpath, and JaCoCo refuses both.
fn stage(dir: &Path, to: &Path, depth: usize) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(dir)?.flatten() {
        let name = entry.file_name();
        let (from, to) = (entry.path(), to.join(&name));
        let name = name.to_string_lossy();
        if name.ends_with(".class") {
            if !to.exists() && std::fs::hard_link(&from, &to).is_err() {
                std::fs::copy(&from, &to)?;
            }
        } else if depth < MAX_PACKAGE_DEPTH && is_package(&name) && from.is_dir() {
            stage(&from, &to, depth + 1)?;
        }
    }
    Ok(())
}

/// Reports `exec` with JaCoCo's command line tool, then deletes it. Classes without a source
/// file in `sources` (generated ones) are left out.
pub(crate) fn collect(
    java: &str,
    cli: &Path,
    exec: &Path,
    classes: &[IpcPath],
    sources: &[IpcPath],
) -> IdeResult<CoverageSuite> {
    let (staged, xml) = (staged_classes(exec), exec.with_extension("xml"));
    let suite = report(java, cli, exec, classes, &staged, &xml).and_then(|xml| {
        let mut acc = Accumulator { has_branches: true, ..Default::default() };
        let roots = sources.iter().map(|root| root.to_path_buf());
        jacoco::parse_with(&xml, &mut acc, |_, package, name| jacoco::source_in(roots.clone(), package, name))?;
        Ok(acc.finish("JaCoCo"))
    });
    let _ = std::fs::remove_dir_all(&staged);
    let _ = std::fs::remove_file(&xml);
    let _ = std::fs::remove_file(exec);
    if let Some(dir) = exec.parent() {
        // Only when nothing else is in it.
        let _ = std::fs::remove_dir(dir);
    }
    suite
}

/// The XML report of `exec` for `classes`, which are put together in `staged`.
fn report(java: &str, cli: &Path, exec: &Path, classes: &[IpcPath], staged: &Path, xml: &Path) -> IdeResult<String> {
    // The agent creates the file when the JVM starts and fills it when it exits.
    if std::fs::metadata(exec).map_or(0, |m| m.len()) == 0 {
        return Err(IdeError::not_found(
            "the application left no coverage data: it was killed or halted before the JaCoCo agent wrote it.",
        ));
    }
    for dir in classes {
        stage(dir, staged, 0)?;
    }
    let mut command = Command::new(java);
    command.arg("-jar").arg(cli).arg("report").arg(exec).arg("--xml").arg(xml).arg("--classfiles").arg(staged);
    let out = ide_core::process::prepare_tool(&mut command, None)
        .output()
        .map_err(|e| IdeError::unavailable(format!("cannot run {java}: {e}")))?;
    if !out.status.success() {
        let text = ide_core::output_encoding::decode_tool_output(&out.stderr).trim().to_owned();
        return Err(IdeError::internal(format!("JaCoCo could not write the coverage report: {text}")));
    }
    crate::read_report(xml)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::error::ErrorKind;

    fn config(args: &[&str]) -> RunConfig {
        RunConfig {
            id: "t".into(),
            name: "t".into(),
            kind: "application".into(),
            command: "/jdk/bin/java".into(),
            args: args.iter().map(|s| s.to_string()).collect(),
            cwd: None,
            env: Default::default(),
            detected: true,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        }
    }

    fn touch(path: PathBuf) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    fn jars() -> JacocoJars {
        JacocoJars { agent: "/data/agent.jar".into(), cli: "/data/cli.jar".into() }
    }

    #[test]
    fn application_and_spring_boot_main_classes_are_covered() {
        let mut c = config(&[]);
        assert!(is_java_application(&c));
        c.kind = "spring-boot".into();
        assert!(is_java_application(&c));
        c.is_test = true;
        assert!(!is_java_application(&c));
        c.is_test = false;
        c.kind = "jar-application".into();
        assert!(is_java_application(&c));
        c.kind = "java".into();
        assert!(!is_java_application(&c));
    }

    /// A JAR of `entries`; a class's content is its entry name.
    fn zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::Write;
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, content) in entries {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(if content.is_empty() { name.as_bytes() } else { content }).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn prepare_jar(root: &Path, args: &[&str]) -> CoveragePrepared {
        let sources = ["app/src/main/java", "lib/src/main/kotlin"].map(|dir| root.join(dir)).to_vec();
        let c = RunConfig { kind: "jar-application".into(), ..config(args) };
        prepare_java(root, &c, &root.join("out"), &jars(), sources)
    }

    #[test]
    fn a_jar_gives_the_classes_of_the_projects_packages() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        touch(root.join("app/src/main/java/com/acme/app/Main.java"));
        touch(root.join("lib/src/main/kotlin/util/Strings.kt"));
        std::fs::write(root.join("lib/src/main/kotlin/util/Strings.kt"), "package com.acme.util\n").unwrap();
        let library = zip(&[("com/acme/util/StringsKt.class", b""), ("com/acme/app/Main.class", b"second")]);
        let boot = zip(&[
            ("org/springframework/boot/loader/JarLauncher.class", b""),
            ("BOOT-INF/lib/util.jar", &library),
            ("BOOT-INF/lib/broken.jar", b"no zip"),
            ("BOOT-INF/lib/dep.jar", &zip(&[("org/dep/Dep.class", b"")])),
            ("BOOT-INF/classes/com/acme/app/Main.class", b""),
            ("BOOT-INF/classes/com/acme/app/../../../../x.class", b""),
            ("BOOT-INF/classes/META-INF/versions/9/com/acme/app/Main.class", b""),
        ]);
        std::fs::create_dir_all(root.join("libs dir")).unwrap();
        std::fs::write(root.join("boot.jar"), boot).unwrap();
        std::fs::write(root.join("libs dir/util.jar"), &library).unwrap();
        let class_path = b"Manifest-Version: 1.0\r\nClass-Path: missing.jar libs%20d\r\n ir/util.jar app/\r\n\r\n";
        let plain = zip(&[("META-INF/MANIFEST.MF", class_path), ("com/acme/app/Main.class", b"")]);
        std::fs::write(root.join("plain.jar"), plain).unwrap();

        for (jar, main) in
            [("boot.jar", "BOOT-INF/classes/com/acme/app/Main.class"), ("plain.jar", "com/acme/app/Main.class")]
        {
            let plan = prepare_jar(root, &["-Xmx1g", "-jar", jar, "-jar", "arg"]);
            let CoveragePrepared::Ready { launch, report, .. } = plan else { panic!("{plan:?}") };
            assert!(launch.args[1].ends_with(",includes=com.acme.app.*:com.acme.util.*"), "{:?}", launch.args);
            assert_eq!(launch.args[2..], ["-jar", jar, "-jar", "arg"]);
            let CoverageReportSpec::JacocoExec { classes, exec, .. } = report else { panic!("{report:?}") };
            let [unpacked] = classes.as_slice() else { panic!("{classes:?}") };
            assert_eq!(std::fs::read_to_string(unpacked.join("com/acme/app/Main.class")).unwrap(), main);
            assert!(unpacked.join("com/acme/util/StringsKt.class").is_file());
            assert!(!unpacked.join("org").exists());
            assert!(!root.join("x.class").exists());
            // Reporting deletes them with the rest of the run's folder.
            assert!(collect("java", Path::new("cli.jar"), &exec, &classes, &[]).is_err());
            assert!(!root.join("out").exists());
        }
    }

    #[test]
    fn refuses_a_jar_without_classes_of_the_project() {
        let tmp = tempfile::tempdir().unwrap();
        touch(tmp.path().join("app/src/main/java/com/acme/app/Main.java"));
        std::fs::write(tmp.path().join("tool.jar"), zip(&[("org/tool/Main.class", b"")])).unwrap();
        let reason = |args: &[&str]| match prepare_jar(tmp.path(), args) {
            CoveragePrepared::Unsupported { reason } => reason,
            plan => panic!("{plan:?}"),
        };
        assert!(reason(&["-jar", "tool.jar"]).contains("no classes of the project"));
        assert!(reason(&["-jar", "missing.jar"]).contains("missing.jar"));
        assert!(reason(&["-jar"]).contains("does not name a JAR"));
    }

    #[test]
    fn adds_the_agent_for_the_packages_of_the_class_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let (root, out) = (tmp.path(), tmp.path().join("out"));
        for class in [
            "app/target/classes/com/acme/app/Main.class",
            "app/target/classes/com/acme/app/web/Api.class",
            "app/target/classes/META-INF/versions/9/x/Y.class",
            "lib/target/classes/com/acme/lib/Lib.class",
            "lib/target/classes/com/acme/util/Util.class",
            "plain/Tool.class",
            "plain/Tool$1.class",
            "plain/module-info.class",
        ] {
            touch(root.join(class));
        }
        touch(root.join("app/target/resources/application.yml"));
        touch(root.join("dep.jar"));
        let entries =
            ["app/target/classes", "app/target/resources", "lib/target/classes", "plain", "missing", "dep.jar"];
        let cp = entries.join(if cfg!(windows) { ";" } else { ":" });
        let c = config(&["-Xmx1g", "-cp", &cp, "com.acme.app.Main", "-cp", "arg"]);

        let CoveragePrepared::Ready { launch, report, .. } =
            prepare_java(root, &c, &out, &jars(), vec![root.join("app/src/main/java")])
        else {
            panic!("not ready");
        };
        let exec = out.join("jacoco.exec");
        let agent = format!(
            "-javaagent:/data/agent.jar=destfile={},includes=Tool:Tool$1:com.acme.app.*:com.acme.lib.*:com.acme.util.*",
            exec.display()
        );
        assert_eq!(launch.command, "/jdk/bin/java");
        assert_eq!(launch.args, ["-Xmx1g", "-cp", &cp, &agent, "com.acme.app.Main", "-cp", "arg"]);
        let CoverageReportSpec::JacocoExec { java, classes, exec: at, .. } = report else { panic!("{report:?}") };
        assert_eq!(java, "/jdk/bin/java");
        assert_eq!(at, IpcPath::from(exec));
        let expected = ["app/target/classes", "lib/target/classes", "plain"].map(|d| IpcPath::from(root.join(d)));
        assert_eq!(classes, expected);
    }

    #[test]
    fn a_folder_of_modules_gives_a_class_folder_for_each() {
        let tmp = tempfile::tempdir().unwrap();
        for class in ["app/module-info.class", "app/com/acme/Main.class", "lib/module-info.class", "lib/util/U.class"] {
            touch(tmp.path().join("mods").join(class));
        }
        let c = config(&["-p", "mods", "-m", "app/com.acme.Main"]);
        let plan = prepare_java(tmp.path(), &c, &tmp.path().join("out"), &jars(), vec![]);
        let CoveragePrepared::Ready { launch, report, .. } = plan else { panic!("{plan:?}") };
        assert!(launch.args[2].ends_with(",includes=com.acme.*:util.*"), "{:?}", launch.args);
        let CoverageReportSpec::JacocoExec { classes, .. } = report else { panic!("{report:?}") };
        assert_eq!(classes, ["mods/app", "mods/lib"].map(|d| IpcPath::from(tmp.path().join(d))));
    }

    #[test]
    fn the_first_of_two_classes_with_one_name_is_reported() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |path: &str| {
            touch(tmp.path().join(path));
            std::fs::write(tmp.path().join(path), path).unwrap();
        };
        for path in ["app/a/Config.class", "lib/a/Config.class", "lib/a/b/Other.class", "lib/a/bundled.jar"] {
            write(path);
        }
        write("lib/META-INF/versions/9/a/Config.class");
        let staged = tmp.path().join("staged");
        for dir in ["app", "lib"] {
            stage(&tmp.path().join(dir), &staged, 0).unwrap();
        }
        assert_eq!(std::fs::read_to_string(staged.join("a/Config.class")).unwrap(), "app/a/Config.class");
        assert!(staged.join("a/b/Other.class").is_file());
        assert!(!staged.join("a/bundled.jar").exists());
        assert!(!staged.join("META-INF").exists());
    }

    #[test]
    fn a_long_package_list_is_left_out() {
        let tmp = tempfile::tempdir().unwrap();
        for n in 0..500 {
            touch(tmp.path().join(format!("classes/package{n}/A.class")));
        }
        let c = config(&["-cp", "classes", "package0.A"]);
        let plan = prepare_java(tmp.path(), &c, &tmp.path().join("out"), &jars(), vec![]);
        let CoveragePrepared::Ready { launch, .. } = plan else { panic!("{plan:?}") };
        assert!(launch.args[2].ends_with("jacoco.exec"), "{}", launch.args[2]);
    }

    #[test]
    fn refuses_what_it_cannot_measure() {
        let tmp = tempfile::tempdir().unwrap();
        touch(tmp.path().join("classes/a/A.class"));
        let reason = |args: &[&str], out: &str| match prepare_java(
            tmp.path(),
            &config(args),
            &tmp.path().join(out),
            &jars(),
            vec![],
        ) {
            CoveragePrepared::Unsupported { reason } => reason,
            plan => panic!("{plan:?}"),
        };
        assert!(reason(&["-cp", "lib.jar", "a.A"], "out").contains("no folder with compiled classes"));
        assert!(reason(&["a.A"], "out").contains("no folder with compiled classes"));
        assert!(reason(&["-cp", "classes", "a.A"], "a,b").contains("comma"));
        assert!(reason(&["-cp", "classes", "a.A"], "a=b").contains("comma"));
    }

    #[test]
    fn a_killed_application_leaves_no_data() {
        let tmp = tempfile::tempdir().unwrap();
        let exec = tmp.path().join("run/jacoco.exec");
        let kind = || collect("java", Path::new("cli.jar"), &exec, &[], &[]).unwrap_err().kind;
        assert_eq!(kind(), ErrorKind::NotFound);
        touch(exec.clone());
        assert_eq!(kind(), ErrorKind::NotFound);
        assert!(!exec.parent().unwrap().exists(), "the run's folder is deleted");
    }

    #[test]
    fn files_without_a_source_are_left_out() {
        let xml = r#"<report name="app"><package name="p">
            <sourcefile name="Gen.java"><line nr="1" mi="0" ci="3" mb="0" cb="0"/></sourcefile>
            <sourcefile name="A.java"><line nr="2" mi="0" ci="3" mb="0" cb="0"/></sourcefile>
        </package></report>"#;
        let mut acc = Accumulator { has_branches: true, ..Default::default() };
        let locate =
            |_: &str, package: &str, name: &str| (name == "A.java").then(|| Path::new("/s").join(package).join(name));
        jacoco::parse_with(xml, &mut acc, locate).unwrap();
        let suite = acc.finish("JaCoCo");
        assert_eq!(suite.files.len(), 1);
        assert_eq!(suite.files[0].path, IpcPath::from(PathBuf::from("/s/p/A.java")));
        assert_eq!(suite.files[0].lines.len(), 1);
    }
}
