//! Maven configuration and property expansion shared by the project model and language servers.

use std::collections::HashMap;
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
        Self::read(&file).user_settings(&file)
    }

    pub fn read(file: &Path) -> Self {
        std::fs::read_to_string(file).map(|text| Self::parse(&text)).unwrap_or_default()
    }

    /// The existing user `settings.xml` that `-s` in the `maven.config` at `file` names:
    /// absolute, or relative to the build's base directory (the folder holding `.mvn`), as
    /// IDEA reads it.
    fn user_settings(&self, file: &Path) -> Option<PathBuf> {
        let path = Path::new(self.settings.as_deref()?);
        let path = if path.is_absolute() { path.to_path_buf() } else { file.parent()?.parent()?.join(path) };
        path.is_file().then_some(path)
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

/// Expand `${user.home}` and `${env.NAME}` in the `<localRepository>` of a Maven settings file.
pub fn expand_local_repository(value: &str, home: &Path) -> String {
    let props = HashMap::from([("user.home".to_owned(), home.to_string_lossy().into_owned())]);
    interpolate(value.trim(), &props)
}

/// Replaces `${key}` with `props[key]` (also `pom.x` → `project.x`, `env.X`), repeatedly
/// for nested references; unknown keys are kept as written. Stops early if expansion would
/// exceed `MAX_LEN` so cyclic or exponential property graphs cannot exhaust memory.
pub fn interpolate(s: &str, props: &HashMap<String, String>) -> String {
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
                .or_else(|| key.strip_prefix("env.").and_then(|v| std::env::var(v).ok()));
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

    #[test]
    fn short_options_accept_an_equals_sign_before_the_value() {
        let config = MavenConfig::parse("-P=ci,!slow\n-D=mode=a=b\n-s=.mvn/settings.xml\n");
        assert_eq!(config.profiles, ["ci", "!slow"]);
        assert_eq!(config.properties["mode"], "a=b");
        assert_eq!(config.settings.as_deref(), Some(".mvn/settings.xml"));
    }
}
