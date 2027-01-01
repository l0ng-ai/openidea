//! Maven configuration and property expansion shared by the project model and language servers.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The `-P`, `-D` and `-s` options of the `.mvn/maven.config` Maven reads before every run.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MavenConfig {
    /// `-P` entries, in order.
    pub profiles: Vec<String>,
    /// `-D` properties.
    pub properties: HashMap<String, String>,
    /// `-s` / `--settings`: the user `settings.xml`, as written.
    settings: Option<String>,
}

impl MavenConfig {
    /// The `maven.config` of a Maven run in `dir`: in the `.mvn` folder of the nearest folder
    /// from `dir` up that has one, as the `mvn` script finds the build's base directory; else
    /// where it would be created in `dir`.
    pub fn file(dir: &Path) -> PathBuf {
        let base = dir.ancestors().find(|d| !d.as_os_str().is_empty() && d.join(".mvn").is_dir());
        base.unwrap_or(dir).join(".mvn").join("maven.config")
    }

    /// The existing user `settings.xml` that `-s` in the `maven.config` of a Maven run in `dir`
    /// names (see [`MavenConfig::file`] and [`MavenConfig::user_settings`]).
    pub fn user_settings_in(dir: &Path) -> Option<PathBuf> {
        let file = Self::file(dir);
        Self::read(&file).user_settings(dir, &file)
    }

    /// The local repository that `-Dmaven.repo.local` gives a Maven run in `dir`, which wins over
    /// every `settings.xml`: from the `maven.config`, else `MAVEN_OPTS` or `.mvn/jvm.config`. `var`
    /// reads the environment of the run. `None` also where Maven versions choose differently
    /// (`MAVEN_ARGS` names one, which only 3.9 and later read, or the last two differ) and when only
    /// Maven or the shell knows a variable in it.
    pub fn local_repository_in(dir: &Path, home: &Path, var: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
        // The last one wins.
        let named = |text: &str| {
            text.split_whitespace().rev().find_map(|w| w.strip_prefix("-Dmaven.repo.local=")).map(str::to_owned)
        };
        let file = Self::file(dir);
        let base = file.parent()?.parent()?.to_string_lossy().into_owned();
        let from_config = || {
            let mut props = Self::read(&file).properties;
            let repo = props.remove("maven.repo.local")?;
            props.insert("user.home".into(), home.to_string_lossy().into_owned());
            props.insert("session.topDirectory".into(), dir.to_string_lossy().into_owned());
            props.insert("session.rootDirectory".into(), base.clone());
            props.insert("maven.multiModuleProjectDirectory".into(), base.clone());
            Some(interpolate_with(&repo, &props, |name| var(name)?.into_string().ok()))
        };
        let from_jvm_options = || {
            let text = std::fs::read_to_string(file.with_file_name("jvm.config")).unwrap_or_default();
            // Maven 4 allows comments there.
            let jvm = text.lines().rev().find_map(|line| named(line.split('#').next()?));
            let jvm = jvm.map(|repo| repo.replace("${MAVEN_PROJECTBASEDIR}", &base));
            let opts = var("MAVEN_OPTS").and_then(|value| named(&value.to_string_lossy()));
            if opts.is_some() && jvm.is_some() && opts != jvm { None } else { opts.or(jvm) }
        };
        if var("MAVEN_ARGS").is_some_and(|value| value.to_string_lossy().contains("maven.repo.local")) {
            return None;
        }
        let repo = from_config().or_else(from_jvm_options)?;
        // Maven takes a relative one from the folder it runs in.
        (!repo.is_empty() && !repo.contains(['$', '"'])).then(|| dir.join(repo))
    }

    pub fn read(file: &Path) -> Self {
        std::fs::read_to_string(file).map(|text| Self::parse(&text)).unwrap_or_default()
    }

    /// The existing user `settings.xml` that `-s` in the `maven.config` at `file` names: absolute,
    /// or relative to `dir`, the folder Maven runs in. Without one there, where Maven would fail,
    /// relative to the build's base directory (the folder holding `.mvn`), as IDEA reads it.
    fn user_settings(&self, dir: &Path, file: &Path) -> Option<PathBuf> {
        let path = self.settings.as_deref()?;
        [dir, file.parent()?.parent()?].iter().map(|base| base.join(path)).find(|path| path.is_file())
    }

    pub fn apply_properties(&self, props: &mut HashMap<String, String>) {
        props.extend(self.properties.iter().map(|(k, v)| (k.clone(), v.clone())));
    }

    /// Since Maven 3.9 each line is one argument (`-P a` and `-P` followed by `a` both work);
    /// lines starting with `#` are comments.
    pub fn parse(text: &str) -> Self {
        let mut config = Self::default();
        let mut args = text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#'));
        while let Some(arg) = args.next() {
            if let Some(value) = option_value(arg, "-P", "--activate-profiles", &mut args) {
                config.profiles.extend(value.split(',').map(str::trim).filter(|p| !p.is_empty()).map(str::to_owned));
            } else if let Some(value) = option_value(arg, "-D", "--define", &mut args) {
                // `-Dname` alone sets it to `true`, as on the command line.
                let (name, value) = value.split_once('=').unwrap_or((value, "true"));
                config.properties.insert(name.trim().to_owned(), value.to_owned());
            } else if let Some(value) = option_value(arg, "-s", "--settings", &mut args) {
                // Maven reads the first one.
                config.settings.get_or_insert_with(|| value.to_owned());
            }
        }
        config
    }
}

/// The value of the option `short` / `long` given in `arg` (`-Pa`, `-P a`, `--activate-profiles=a`)
/// or as the next argument.
fn option_value<'a>(
    arg: &'a str,
    short: &str,
    long: &str,
    args: &mut impl Iterator<Item = &'a str>,
) -> Option<&'a str> {
    let value = match arg.strip_prefix(long) {
        Some(rest) if rest.is_empty() || rest.starts_with(['=', ' ', '\t']) => rest,
        Some(_) => return None,
        None => arg.strip_prefix(short)?,
    };
    match value.trim_start_matches('=').trim() {
        "" => args.next(),
        value => Some(value),
    }
}

/// The last `maven.repo.local` definition wins, including the split and long forms of `-D`.
pub fn local_repository_option(options: &[String]) -> Option<&str> {
    let mut args = options.iter().map(String::as_str);
    let mut repo = None;
    while let Some(arg) = args.next() {
        if let Some(value) = option_value(arg, "-D", "--define", &mut args)
            && let Some(path) = value.strip_prefix("maven.repo.local=")
        {
            repo = Some(path);
        }
    }
    repo
}

/// Expand `${user.home}` and `${env.NAME}` in the `<localRepository>` of a Maven settings file.
pub fn expand_local_repository(value: &str, home: &Path) -> String {
    let props = HashMap::from([("user.home".to_owned(), home.to_string_lossy().into_owned())]);
    interpolate(value.trim(), &props)
}

/// Replaces `${key}` with `props[key]` (also `pom.x` → `project.x`, `env.X`), repeatedly
/// for nested references; unknown keys are kept as written. Stops early if expansion would
/// exceed `MAX_LEN` so cyclic or exponential property graphs cannot exhaust memory.
pub fn interpolate(s: &str, props: &HashMap<String, String>) -> String {
    interpolate_with(s, props, |name| std::env::var(name).ok())
}

fn interpolate_with(s: &str, props: &HashMap<String, String>, env: impl Fn(&str) -> Option<String>) -> String {
    const MAX_LEN: usize = 64 * 1024;
    let mut out = s.to_owned();
    for _ in 0..10 {
        if !out.contains("${") {
            break;
        }
        let mut next = String::with_capacity(out.len());
        let mut rest = out.as_str();
        while let Some(i) = rest.find("${") {
            if next.len().saturating_add(i) > MAX_LEN {
                return out;
            }
            next.push_str(&rest[..i]);
            let tail = &rest[i + 2..];
            let Some(end) = tail.find('}') else {
                if next.len().saturating_add(rest.len() - i) > MAX_LEN {
                    return out;
                }
                next.push_str(&rest[i..]);
                rest = "";
                break;
            };
            let key = &tail[..end];
            let alias = key.strip_prefix("pom.").map(|k| format!("project.{k}"));
            let value = props
                .get(key)
                .or_else(|| alias.as_ref().and_then(|a| props.get(a)))
                .cloned()
                .or_else(|| key.strip_prefix("env.").and_then(&env));
            let piece = match value.as_deref() {
                Some(v) => v,
                None => &rest[i..i + 3 + end],
            };
            if next.len().saturating_add(piece.len()) > MAX_LEN {
                return out;
            }
            next.push_str(piece);
            rest = &tail[end + 1..];
        }
        if next.len().saturating_add(rest.len()) > MAX_LEN {
            return out;
        }
        next.push_str(rest);
        if next == out {
            break;
        }
        out = next;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Maven 3.8.4, 3.9.16, 3.10.3 and 4.0.0-rc-7 take a relative `-s` from the folder they run in.
    #[test]
    fn relative_settings_are_those_of_the_folder_maven_runs_in() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, module) = (tmp.path().join("build"), tmp.path().join("build/module"));
        std::fs::create_dir_all(build.join(".mvn")).unwrap();
        std::fs::create_dir_all(&module).unwrap();
        std::fs::write(build.join(".mvn/maven.config"), "-s\nsettings.xml\n").unwrap();
        assert_eq!(MavenConfig::user_settings_in(&module), None);
        std::fs::write(build.join("settings.xml"), "<settings/>").unwrap();
        assert_eq!(MavenConfig::user_settings_in(&build), Some(build.join("settings.xml")));
        assert_eq!(MavenConfig::user_settings_in(&module), Some(build.join("settings.xml")), "Maven would fail");
        std::fs::write(module.join("settings.xml"), "<settings/>").unwrap();
        assert_eq!(MavenConfig::user_settings_in(&module), Some(module.join("settings.xml")));
    }

    #[test]
    fn short_options_accept_an_equals_sign_before_the_value() {
        let config = MavenConfig::parse("-P=ci,!slow\n-D=mode=a=b\n-s=.mvn/settings.xml\n");
        assert_eq!(config.profiles, ["ci", "!slow"]);
        assert_eq!(config.properties["mode"], "a=b");
        assert_eq!(config.settings.as_deref(), Some(".mvn/settings.xml"));
    }

    /// What Maven 3.8.4, 3.9.16, 3.10.3 and 4.0.0-rc-7 use as their local repository.
    #[test]
    fn the_options_of_a_maven_run_name_its_local_repository() {
        const OPTION: &str = "-Dmaven.repo.local=";
        let tmp = tempfile::tempdir().unwrap();
        let (build, module) = (tmp.path().join("build"), tmp.path().join("build/module"));
        std::fs::create_dir_all(build.join(".mvn")).unwrap();
        std::fs::create_dir_all(&module).unwrap();
        let write = |name: &str, text: &str| std::fs::write(build.join(".mvn").join(name), text).unwrap();
        let abs = |name: &str| tmp.path().join(name);
        let option = |name: &str| format!("{OPTION}{}", abs(name).display());
        let run = |dir: &Path, vars: [(&str, &str); 2]| {
            MavenConfig::local_repository_in(dir, Path::new("/home/me"), |name| {
                vars.iter().find(|(k, v)| *k == name && !v.is_empty()).map(|(_, v)| v.into())
            })
        };
        let with = |opts: &str, args: &str| run(&build, [("MAVEN_OPTS", opts), ("MAVEN_ARGS", args)]);
        let plain = || with("", "");

        // Which one wins.
        assert_eq!(plain(), None);
        write("jvm.config", &format!("-Xmx1g {} -Da=b\n", option("jvm")));
        assert_eq!(plain(), Some(abs("jvm")));
        assert_eq!(with("-Xmx1g", "-B"), Some(abs("jvm")));
        assert_eq!(with(&option("jvm"), ""), Some(abs("jvm")));
        assert_eq!(with(&option("opts"), ""), None, "Maven 3 takes MAVEN_OPTS, Maven 4 jvm.config");
        write("maven.config", &format!("{}\n{}\n", option("first"), option("config")));
        assert_eq!(with(&option("opts"), ""), Some(abs("config")));
        assert_eq!(with("", &option("args")), None, "Maven 3.8 doesn't read MAVEN_ARGS");
        assert_eq!(with("", "-D maven.repo.local=/args"), None);
        assert_eq!(run(&module, [("", ""); 2]), Some(abs("config")), "the `.mvn` of the build");

        write("jvm.config", &format!("# {}\n", option("jvm")));
        write("maven.config", &format!("# {}\n-Dmaven.repo.local.tail=/tail\n", option("config")));
        assert_eq!(plain(), None, "comments and a second repository");
        assert_eq!(with(&format!("{} {}", option("a"), option("b")), ""), Some(abs("b")));

        // The path. On Windows it gets the drive of the folder.
        let rooted = |path: &str| build.join(path);
        let config = |value: &str| write("maven.config", &format!("-Dbase=/base\n{OPTION}{value}\n"));
        config("repo");
        assert_eq!(plain(), Some(build.join("repo")));
        assert_eq!(run(&module, [("", ""); 2]), Some(module.join("repo")), "from the folder Maven runs in");
        config("/with space/repo");
        assert_eq!(plain(), Some(rooted("/with space/repo")));
        config("${base}/repo");
        assert_eq!(plain(), Some(rooted("/base/repo")));
        config("${user.home}/repo");
        assert_eq!(plain(), Some(rooted("/home/me/repo")));
        config("${env.REPO_HOME}/repo");
        assert_eq!(run(&build, [("REPO_HOME", "/project"), ("", "")]), Some(rooted("/project/repo")));
        for root in ["session.rootDirectory", "maven.multiModuleProjectDirectory"] {
            config(&format!("${{{root}}}/repo"));
            assert_eq!(run(&module, [("", ""); 2]), Some(build.join("repo")), "{root}");
        }
        for unknown in ["${unknown}/repo", ""] {
            config(unknown);
            assert_eq!(with(&option("opts"), ""), None, "{unknown:?}");
        }

        // A `.mvn` nearer to the run replaces the build's, even without options.
        config("/build");
        std::fs::create_dir(module.join(".mvn")).unwrap();
        assert_eq!(run(&module, [("", ""); 2]), None);

        write("maven.config", "");
        write("jvm.config", &format!("{OPTION}${{MAVEN_PROJECTBASEDIR}}/repo\n"));
        assert_eq!(plain(), Some(build.join("repo")));
        write("jvm.config", &format!("{OPTION}$HOME/repo\n"));
        assert_eq!(plain(), None, "only Maven 4 expands it");
    }
}
