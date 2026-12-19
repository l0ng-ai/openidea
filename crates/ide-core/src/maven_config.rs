//! `.mvn/maven.config`: the options Maven reads before every run of a build, read by the
//! project model (profiles, properties) and by the language servers' settings (`-s`).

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
