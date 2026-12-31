//! Compiling for a JDK older than 8. The resident compiler is Java 8 bytecode, so such a JDK
//! can't run it: a newer installed one does, compiling against the project JDK's own classes.
use super::*;

/// The oldest JDK that runs `ai.openidea.javac.Server`.
const SERVER_JAVA: u32 = 8;

/// The newest javac that still has `-source <level>`.
fn last_supporting(level: u32) -> u32 {
    match level {
        7.. => 19,
        6 => 11,
        _ => 8,
    }
}

/// The JDK whose javac compiles for a project on `java_home`, with the options for it.
#[derive(Debug, PartialEq)]
pub(super) struct Compiler {
    pub java_home: PathBuf,
    pub options: Vec<String>,
}

/// `None` when `java_home` runs the compiler itself; else the oldest of `installed` that does and
/// still compiles for it.
pub(super) fn compiler_for(
    java_home: &Path,
    options: &[String],
    installed: impl FnOnce() -> Vec<PathBuf>,
) -> IdeResult<Option<Compiler>> {
    let Some(major) = jdk_major(java_home).filter(|m| *m < SERVER_JAVA) else { return Ok(None) };
    let source = options.iter().position(|o| o == "-source" || o == "--source").and_then(|at| options.get(at + 1));
    let last = last_supporting(source.and_then(|level| feature(level)).unwrap_or(major));
    let home = installed()
        .into_iter()
        .filter_map(|home| Some((jdk_major(&home)?, home)))
        .filter(|(m, _)| (SERVER_JAVA..=last).contains(m))
        .min_by_key(|(m, _)| *m)
        .map(|(_, home)| home)
        .ok_or_else(|| {
            IdeError::unavailable(format!(
                "Compiling for JDK {major} needs a JDK from {SERVER_JAVA} to {last} installed next to it (JDK \
                 {SERVER_JAVA} fits best)"
            ))
        })?;
    let mut options = options.to_vec();
    let has = |options: &[String], names: &[&str]| options.iter().any(|o| names.contains(&o.as_str()));
    if !has(&options, &["-source", "--source", "--release"]) {
        options.extend(["-source".into(), format!("1.{major}")]);
    }
    if !has(&options, &["-target", "--target", "--release"]) {
        options.extend(["-target".into(), format!("1.{major}")]);
    }
    let boot = boot_classes(java_home);
    if !boot.is_empty()
        && !has(&options, &["--release", "--boot-class-path"])
        && !options.iter().any(|o| o.starts_with("-bootclasspath") || o.starts_with("-Xbootclasspath"))
    {
        let separator = if cfg!(windows) { ";" } else { ":" };
        options.push("-bootclasspath".into());
        options.push(boot.iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>().join(separator));
    }
    // "source value 1.7 is obsolete" on every compilation.
    options.push("-Xlint:-options".into());
    Ok(Some(Compiler { java_home: home, options }))
}

/// The platform classes of a JDK with a `rt.jar`.
fn boot_classes(home: &Path) -> Vec<PathBuf> {
    let Some(lib) = [home.join("jre/lib"), home.join("lib")].into_iter().find(|l| l.join("rt.jar").is_file()) else {
        return Vec::new();
    };
    ["resources.jar", "rt.jar", "jsse.jar", "jce.jar", "charsets.jar"]
        .iter()
        .map(|name| lib.join(name))
        .filter(|jar| jar.is_file())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jdk(dir: &Path, version: &str) -> PathBuf {
        let home = dir.join(version);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("release"), format!("JAVA_VERSION=\"{version}\"\n")).unwrap();
        home
    }

    fn strings(options: &[&str]) -> Vec<String> {
        options.iter().map(|o| (*o).to_owned()).collect()
    }

    #[test]
    fn a_jdk_older_than_the_compiler_borrows_a_newer_one() {
        let tmp = tempfile::tempdir().unwrap();
        let old = jdk(tmp.path(), "1.7.0_80");
        let lib = old.join("jre/lib");
        std::fs::create_dir_all(&lib).unwrap();
        std::fs::write(lib.join("rt.jar"), "").unwrap();
        std::fs::write(lib.join("jce.jar"), "").unwrap();
        let (eight, eleven, newest) =
            (jdk(tmp.path(), "1.8.0_402"), jdk(tmp.path(), "11.0.2"), jdk(tmp.path(), "21.0.1"));
        let boot = std::env::join_paths([lib.join("rt.jar"), lib.join("jce.jar")]).unwrap().into_string().unwrap();

        let compiler = |options: &[&str], installed: &[&PathBuf]| {
            compiler_for(&old, &strings(options), || installed.iter().map(|p| (*p).clone()).collect())
        };
        let picked = compiler(&["-g"], &[&newest, &old, &eleven, &eight]).unwrap().unwrap();
        assert_eq!(picked.java_home, eight);
        assert_eq!(
            picked.options,
            strings(&["-g", "-source", "1.7", "-target", "1.7", "-bootclasspath", &boot, "-Xlint:-options"])
        );
        // The module's own level and boot classes stay.
        let own = ["-source", "1.6", "-target", "1.6", "-bootclasspath", "/own/rt.jar"];
        let picked = compiler(&own, &[&eleven]).unwrap().unwrap();
        assert_eq!((picked.java_home, &picked.options[..6]), (eleven, &strings(&own)[..]));

        let seventeen = jdk(tmp.path(), "17.0.9");
        assert_eq!(compiler(&[], &[&seventeen]).unwrap().unwrap().java_home, seventeen);
        let error = compiler(&own, &[&seventeen]).unwrap_err();
        assert!(error.message.contains("JDK from 8 to 11"), "{}", error.message);
        let error = compiler(&[], &[&old, &newest]).unwrap_err();
        assert!(error.message.contains("JDK from 8 to 19"), "{}", error.message);
        assert!(compiler_for(&eight, &[], || panic!("not needed")).unwrap().is_none());
    }
}
