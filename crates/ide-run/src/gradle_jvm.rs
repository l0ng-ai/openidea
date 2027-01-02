//! VM options for the JVMs a Gradle build forks (`bootRun`, `run`, `test`): Gradle has no
//! command-line switch for them, so a launch passes an init script that adds them to every
//! `JavaExec` and `Test` task (`--init-script <file>`). Gradle's own JVM is left alone.

use std::path::{Path, PathBuf};

/// Groovy string literal (single-quoted, `\` and `'` escaped).
pub fn groovy_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

const HEADER: &str = r#"// Written by OpenIDEA: VM options of the run configuration.
import org.gradle.util.GradleVersion
// `configureEach` (lazy) is Gradle 4.9+; older ones configure each task as it is added.
def each = { tasks, Closure action -> GradleVersion.current() >= GradleVersion.version('4.9') ? tasks.configureEach(action) : tasks.all(action) }
// Isolated Projects forbids reading other projects (`allprojects`, `projectsEvaluated`): there
// (Gradle 8.8+) each project is configured on its own instead. Its `BuildFeatures` (8.5+) is
// only injected, so a class compiled here reads it.
def isolated = false
// When that fails, the build is treated as one without Isolated Projects.
if (GradleVersion.current() >= GradleVersion.version('8.8')) try {
    def features = new GroovyClassLoader(Gradle.classLoader).parseClass('''
        abstract class OpenideaIsolatedProjects implements org.gradle.api.Plugin<org.gradle.api.invocation.Gradle> {
            @javax.inject.Inject abstract org.gradle.api.configuration.BuildFeatures getFeatures()
            boolean active
            void apply(org.gradle.api.invocation.Gradle gradle) { active = features.isolatedProjects.active.getOrElse(false) }
        }''')
    gradle.pluginManager.apply(features)
    isolated = gradle.plugins.getPlugin(features).active
} catch (Throwable ignored) {}
def eachProject = { Closure action -> isolated ? gradle.lifecycle.beforeProject(action) : allprojects(action) }
"#;

/// The init script adding `jvm_args` (one argument each) to the forked JVMs.
pub fn init_script(jvm_args: &[String]) -> String {
    let list = jvm_args.iter().map(|a| groovy_string(a)).collect::<Vec<_>>().join(", ");
    format!(
        "{HEADER}eachProject {{ p ->\n    \
             each(p.tasks.withType(JavaExec)) {{ t -> t.jvmArgs([{list}]) }}\n    \
             each(p.tasks.withType(Test)) {{ t -> t.jvmArgs([{list}]) }}\n\
         }}\n"
    )
}

/// An init script running `action` (Groovy, with the task as `t`) on every `JavaExec` task of
/// the build, with the same Gradle-version and Isolated Projects handling as [`init_script`].
pub fn java_exec_script(comment: &str, action: &str) -> String {
    let header = HEADER.replacen("VM options of the run configuration.", comment, 1);
    format!("{header}eachProject {{ p ->\n    each(p.tasks.withType(JavaExec)) {{ t -> {action} }}\n}}\n")
}

/// Where the scripts are written: a folder of this user, as Gradle runs what it finds there.
pub fn default_dir() -> std::io::Result<PathBuf> {
    ide_core::private_temp::dir("gradle")
}

/// Writes the script for `jvm_args` under `dir` (named by its content, so launches share
/// it and nothing needs deleting) and returns its path.
pub fn write_init_script(dir: &Path, jvm_args: &[String]) -> std::io::Result<PathBuf> {
    write_script(dir, "jvm-args", &init_script(jvm_args))
}

/// Writes the init script `text` under `dir` as `<prefix>-<hash>.init.gradle` (written
/// once per content, so launches share it) and returns its path.
pub fn write_script(dir: &Path, prefix: &str, text: &str) -> std::io::Result<PathBuf> {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    let file = dir.join(format!("{prefix}-{:016x}.init.gradle", h.finish()));
    if std::fs::read_to_string(&file).is_ok_and(|t| t == text) {
        return Ok(file);
    }
    std::fs::create_dir_all(dir)?;
    let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&tmp, text)?;
    ide_core::replace::rename_over(&tmp, &file).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn adds_each_argument_to_java_exec_and_test_tasks() {
        let script = init_script(&args(&["-Ddemo.flag=on", "--add-opens", "java.base/java.lang=ALL-UNNAMED"]));
        let list = "['-Ddemo.flag=on', '--add-opens', 'java.base/java.lang=ALL-UNNAMED']";
        assert!(script.contains(&format!("each(p.tasks.withType(JavaExec)) {{ t -> t.jvmArgs({list}) }}")), "{script}");
        assert!(script.contains(&format!("each(p.tasks.withType(Test)) {{ t -> t.jvmArgs({list}) }}")), "{script}");
        // Gradle before 4.9 has no `configureEach` (#3864).
        assert!(script.contains("? tasks.configureEach(action) : tasks.all(action)"), "{script}");
    }

    #[test]
    fn escapes_quotes_backslashes_and_keeps_spaces_and_dollars() {
        let script = init_script(&args(&[r"-Dpath=C:\Program Files\app", "-Dq=it's", "-Dv=${x}"]));
        assert!(script.contains(r"'-Dpath=C:\\Program Files\\app'"), "{script}");
        assert!(script.contains(r"'-Dq=it\'s'"), "{script}");
        // Single-quoted Groovy strings don't interpolate.
        assert!(script.contains("'-Dv=${x}'"), "{script}");
    }

    #[test]
    fn writes_one_file_per_content() {
        let dir = tempfile::tempdir().unwrap();
        let a = write_init_script(dir.path(), &args(&["-Xmx1g"])).unwrap();
        let again = write_init_script(dir.path(), &args(&["-Xmx1g"])).unwrap();
        let b = write_init_script(dir.path(), &args(&["-Xmx2g"])).unwrap();
        assert_eq!(a, again);
        assert_ne!(a, b);
        assert_eq!(std::fs::read_to_string(&a).unwrap(), init_script(&args(&["-Xmx1g"])));
        assert!(a.to_string_lossy().ends_with(".init.gradle"));
    }
}
