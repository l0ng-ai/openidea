//! Which profiles of a POM Maven turns on for a project, decided as Maven 3.9 does
//! (`DefaultProfileSelector` and its activators): from the `-P` entries, the `-D` properties of
//! `.mvn/maven.config`, the JDK Maven runs on, the OS and the files of the project.

use super::{RawProfile, interpolate, jdk_matches};
use crate::xml::Element;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// What decides profile activation besides the POMs and the machine. The `.mvn/maven.config`
/// of each build is read with its POMs.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct ProfileActivation {
    /// `-P` entries of every Maven run (`!id` or `-id` turns a profile off): Settings › Maven's
    /// active profiles and the `<activeProfiles>` of the user `settings.xml`.
    pub profiles: Vec<String>,
    /// `-P` entries chosen in the Maven tool window.
    pub choices: Vec<String>,
    /// Feature version of the JDK Maven runs on.
    pub jdk: Option<u32>,
}

impl ProfileActivation {
    /// For the builds under `root`, with the Maven tool window's `choices`.
    pub fn new(
        root: &Path,
        settings: &ide_core::settings::MavenSettings,
        choices: &[String],
        jdk: Option<u32>,
    ) -> Self {
        let mut profiles = settings.profiles(&[]);
        if let Some(file) = super::user_settings_file(root, settings) {
            profiles.extend(super::settings_active_profiles(&file));
        }
        Self { profiles, choices: choices.to_vec(), jdk }
    }

    /// `Some(false)` when a `-P` entry turns profile `id` off (that wins in Maven, whatever the
    /// order), `Some(true)` when one turns it on. The tool window's entries for `except` are
    /// left out.
    fn explicit(&self, config: &MavenConfig, id: &str, except: Option<&str>) -> Option<bool> {
        let choices = self.choices.iter().filter(|c| except.is_none_or(|except| entry(c).1 != except));
        let mut on = None;
        for (turns_on, entry) in self.profiles.iter().chain(&config.profiles).chain(choices).map(|e| entry(e)) {
            if entry == id {
                if !turns_on {
                    return Some(false);
                }
                on = Some(true);
            }
        }
        on
    }
}

/// A `-P` entry as (turns the profile on, its id): `!id` and `-id` turn it off, `+id` and
/// Maven 3.9's optional `?id` turn it on.
fn entry(entry: &str) -> (bool, &str) {
    let entry = entry.trim();
    let (on, id) = match entry.strip_prefix(['!', '-']) {
        Some(id) => (false, id),
        None => (true, entry.strip_prefix('+').unwrap_or(entry)),
    };
    (on, id.strip_prefix('?').unwrap_or(id).trim())
}

/// The `-P`, `-D` and `-s` options of the `.mvn/maven.config` Maven reads before every run.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct MavenConfig {
    profiles: Vec<String>,
    properties: HashMap<String, String>,
    /// `-s` / `--settings`: the user `settings.xml`, as written.
    settings: Option<String>,
}

impl MavenConfig {
    /// The `maven.config` of a Maven run in `dir`: in the `.mvn` folder of the nearest folder
    /// from `dir` up that has one, as the `mvn` script finds the build's base directory; else
    /// where it would be created in `dir`.
    pub(crate) fn file(dir: &Path) -> PathBuf {
        let base = dir.ancestors().find(|d| !d.as_os_str().is_empty() && d.join(".mvn").is_dir());
        base.unwrap_or(dir).join(".mvn").join("maven.config")
    }

    pub(crate) fn read(file: &Path) -> Self {
        std::fs::read_to_string(file).map(|text| Self::parse(&text)).unwrap_or_default()
    }

    /// The existing user `settings.xml` that `-s` in the `maven.config` at `file` names:
    /// absolute, or relative to the build's base directory (the folder holding `.mvn`), as
    /// IDEA reads it.
    pub(crate) fn user_settings(&self, file: &Path) -> Option<PathBuf> {
        let path = Path::new(self.settings.as_deref()?);
        let path = if path.is_absolute() { path.to_path_buf() } else { file.parent()?.parent()?.join(path) };
        path.is_file().then_some(path)
    }

    pub(super) fn apply_properties(&self, props: &mut HashMap<String, String>) {
        props.extend(self.properties.iter().map(|(k, v)| (k.clone(), v.clone())));
    }

    /// Since Maven 3.9 each line is one argument (`-P a` and `-P` followed by `a` both work);
    /// lines starting with `#` are comments.
    fn parse(text: &str) -> Self {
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
        Some(rest) if rest.is_empty() || rest.starts_with(['=', ' ', '\t']) => rest.trim_start_matches('='),
        Some(_) => return None,
        None => arg.strip_prefix(short)?,
    };
    match value.trim() {
        "" => args.next(),
        value => Some(value),
    }
}

/// A profile's `<activation>`.
#[derive(Clone, Debug, Default)]
pub(crate) struct Activation {
    pub(crate) by_default: bool,
    /// `<jdk>`: `21`, `1.8`, `[17,)`, `!21`.
    pub(crate) jdk: Option<String>,
    os: Option<OsCondition>,
    property: Option<PropertyCondition>,
    file: Option<FileCondition>,
}

#[derive(Clone, Debug, Default)]
struct OsCondition {
    family: Option<String>,
    name: Option<String>,
    arch: Option<String>,
    version: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct PropertyCondition {
    name: String,
    value: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct FileCondition {
    exists: Option<String>,
    missing: Option<String>,
}

impl Activation {
    pub(crate) fn read(profile: &Element) -> Self {
        let Some(a) = profile.child("activation") else { return Self::default() };
        Self {
            by_default: a.text_of("activeByDefault").is_some_and(|v| v.eq_ignore_ascii_case("true")),
            // Present but empty, Maven's prefix match takes any JDK.
            jdk: a.child("jdk").map(|jdk| jdk.text.trim().to_owned()),
            os: a.child("os").map(|os| OsCondition {
                family: os.text_of("family"),
                name: os.text_of("name"),
                arch: os.text_of("arch"),
                version: os.text_of("version"),
            }),
            property: a
                .child("property")
                .map(|p| PropertyCondition { name: p.text_of("name").unwrap_or_default(), value: p.text_of("value") }),
            file: a.child("file").map(|f| FileCondition { exists: f.text_of("exists"), missing: f.text_of("missing") }),
        }
    }

    pub(crate) fn checks_files(&self) -> bool {
        self.file.is_some()
    }

    fn is_empty(&self) -> bool {
        self.jdk.is_none() && self.os.is_none() && self.property.is_none() && self.file.is_none()
    }
}

/// What the profiles of one project are activated with.
pub(crate) struct Env<'a> {
    pub(crate) activation: &'a ProfileActivation,
    pub(crate) config: &'a MavenConfig,
    /// The folder of the project being built, also for the profiles its parents declare.
    pub(crate) basedir: &'a Path,
}

impl Env<'_> {
    /// Whether the `<activation>` conditions of each profile hold; the files they look at are
    /// added to `files`. `properties` are the own `<properties>` of the POM declaring them.
    pub(crate) fn conditions(
        &self,
        profiles: &[RawProfile],
        properties: &[(String, String)],
        files: &mut Vec<PathBuf>,
    ) -> Vec<bool> {
        if profiles.iter().all(|p| p.activation.is_empty()) {
            return vec![false; profiles.len()];
        }
        let props = self.interpolation(properties);
        profiles.iter().map(|p| self.holds(&p.activation, &props, files)).collect()
    }

    /// Which profiles are on: those a `-P` entry turns on or whose `conditions` hold, unless one
    /// turns them off; the `activeByDefault` ones only when no other profile of the POM is on.
    /// The tool window's choice for profile `except` is left out.
    pub(crate) fn select(&self, profiles: &[RawProfile], conditions: &[bool], except: Option<&str>) -> Vec<bool> {
        let explicit: Vec<Option<bool>> =
            profiles.iter().map(|p| self.activation.explicit(self.config, &p.id, except)).collect();
        let mut on: Vec<bool> = explicit.iter().zip(conditions).map(|(e, &holds)| e.unwrap_or(holds)).collect();
        if !on.contains(&true) {
            for ((on, p), e) in on.iter_mut().zip(profiles).zip(&explicit) {
                *on = p.activation.by_default && *e != Some(false);
            }
        }
        on
    }

    /// Whether each profile is on unless the Maven tool window turns it off: what the tool
    /// window shows as on by default, so that unticking it passes `-P!id`.
    pub(crate) fn implicit(&self, profiles: &[RawProfile], conditions: &[bool]) -> Vec<bool> {
        profiles.iter().enumerate().map(|(i, p)| self.select(profiles, conditions, Some(&p.id))[i]).collect()
    }

    /// Values for `${…}` in activation conditions: the declaring POM's own properties, then the
    /// `-D` ones, then the JVM's; `${basedir}` is the project's.
    fn interpolation(&self, properties: &[(String, String)]) -> HashMap<String, String> {
        let mut props: HashMap<String, String> = ["os.name", "os.arch", "user.home"]
            .into_iter()
            .filter_map(|k| Some((k.to_owned(), system_property(k)?)))
            .collect();
        self.config.apply_properties(&mut props);
        props.extend(properties.iter().cloned());
        let basedir = self.basedir.to_string_lossy().into_owned();
        props.insert("project.basedir".into(), basedir.clone());
        props.insert("basedir".into(), basedir);
        props
    }

    /// Since Maven 3.2.2 every condition present has to hold, and one at least has to be present.
    fn holds(&self, a: &Activation, props: &HashMap<String, String>, files: &mut Vec<PathBuf>) -> bool {
        let jdk = self.activation.jdk;
        let results = [
            a.jdk.as_ref().map(|spec| jdk.is_some() && (spec.is_empty() || jdk_matches(spec, jdk))),
            a.os.as_ref().map(|os| os_matches(os, props)),
            a.property.as_ref().map(|p| self.property_matches(p, props)),
            a.file.as_ref().map(|f| self.file_matches(f, props, files)),
        ];
        let mut present = results.into_iter().flatten().peekable();
        present.peek().is_some() && present.all(|holds| holds)
    }

    fn property_matches(&self, p: &PropertyCondition, props: &HashMap<String, String>) -> bool {
        let name = interpolate(&p.name, props);
        let (negated, name) = negation(&name);
        if name.is_empty() {
            return false;
        }
        let actual = self.config.properties.get(name).cloned().or_else(|| system_property(name));
        match p.value.as_deref().map(|v| interpolate(v, props)) {
            Some(value) => {
                let (negated, value) = negation(&value);
                negated != (actual.as_deref() == Some(value))
            }
            None => negated != actual.is_some_and(|v| !v.is_empty()),
        }
    }

    fn file_matches(&self, f: &FileCondition, props: &HashMap<String, String>, files: &mut Vec<PathBuf>) -> bool {
        let (path, missing) = match (&f.exists, &f.missing) {
            (Some(path), _) => (path, false),
            (None, Some(path)) => (path, true),
            (None, None) => return false,
        };
        let path = crate::gradle::normalize(&self.basedir.join(interpolate(path, props)));
        let exists = path.exists();
        files.push(path);
        exists != missing
    }
}

fn negation(value: &str) -> (bool, &str) {
    match value.strip_prefix('!') {
        Some(rest) => (true, rest),
        None => (false, value),
    }
}

/// `<os>` as Maven 3.9 matches it (`org.apache.maven.utils.Os`) against what Java reports for
/// this machine.
fn os_matches(os: &OsCondition, props: &HashMap<String, String>) -> bool {
    let name = os_name().to_lowercase();
    let test = |value: &Option<String>, matches: &dyn Fn(&str) -> bool| {
        value.as_deref().is_none_or(|v| {
            let v = interpolate(v, props).to_lowercase();
            let (negated, v) = negation(&v);
            negated != matches(v)
        })
    };
    (os.family.is_some() || os.name.is_some() || os.arch.is_some())
        // The OS version Java reports is not known here.
        && os.version.is_none()
        && test(&os.family, &|family| family_matches(family, &name))
        && test(&os.name, &|n| n == name)
        && test(&os.arch, &|arch| arch == os_arch())
}

fn family_matches(family: &str, os_name: &str) -> bool {
    let windows = os_name.contains("windows");
    let win9x = windows && ["95", "98", "me", "ce"].iter().any(|v| os_name.contains(v));
    let mac = os_name.contains("mac") || os_name.contains("darwin");
    match family {
        "windows" => windows,
        "win9x" => win9x,
        "winnt" => windows && !win9x,
        "dos" => cfg!(windows) && !os_name.contains("netware"),
        "mac" => mac,
        "unix" => !cfg!(windows) && !os_name.contains("openvms") && (!mac || os_name.ends_with('x')),
        "tandem" => os_name.contains("nonstop_kernel"),
        "z/os" => os_name.contains("z/os") || os_name.contains("os/390"),
        family => os_name.contains(family),
    }
}

/// `os.name` as Java reports it; on Windows it also names the version, which is not known here.
fn os_name() -> &'static str {
    match std::env::consts::OS {
        "macos" => "Mac OS X",
        "windows" => "Windows",
        "linux" => "Linux",
        "freebsd" => "FreeBSD",
        "openbsd" => "OpenBSD",
        "netbsd" => "NetBSD",
        "solaris" | "illumos" => "SunOS",
        "aix" => "AIX",
        os => os,
    }
}

/// `os.arch` as Java reports it.
fn os_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" if cfg!(target_os = "macos") => "x86_64",
        "x86_64" => "amd64",
        "x86" if cfg!(windows) => "x86",
        "x86" => "i386",
        "powerpc64" if cfg!(target_endian = "little") => "ppc64le",
        "powerpc64" => "ppc64",
        arch => arch,
    }
}

/// The system properties of Maven's JVM that conditions use: the environment as `env.*`, and
/// those of the JVM's own that are known here.
fn system_property(name: &str) -> Option<String> {
    if let Some(var) = name.strip_prefix("env.") {
        return std::env::var(var).ok();
    }
    match name {
        "os.name" => Some(os_name().to_owned()),
        "os.arch" => Some(os_arch().to_owned()),
        "user.home" => dirs::home_dir().map(|home| home.to_string_lossy().into_owned()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profiles(xml: &str) -> Vec<RawProfile> {
        super::super::parse_pom(&format!("<project><profiles>{xml}</profiles></project>")).unwrap().profiles
    }

    fn holds(env: &Env, activation: &str) -> bool {
        let profiles = profiles(&format!("<profile><id>p</id><activation>{activation}</activation></profile>"));
        env.conditions(&profiles, &[], &mut Vec::new())[0]
    }

    #[test]
    fn maven_config_takes_one_option_per_line() {
        let config = MavenConfig::parse(
            "# shared options\n-Pci,!slow\n-P\nnative\n--activate-profiles=docs\n-Dflavor=x\n-Dquick\n-D\nmode=a=b\n-T4\n",
        );
        assert_eq!(config.profiles, ["ci", "!slow", "native", "docs"]);
        let properties = HashMap::from(
            [("flavor", "x"), ("quick", "true"), ("mode", "a=b")].map(|(k, v)| (k.to_owned(), v.to_owned())),
        );
        assert_eq!(config.properties, properties);
    }

    #[test]
    fn conditions_hold_as_mavens_activators_decide() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("present")).unwrap();
        let activation = ProfileActivation { jdk: Some(21), ..Default::default() };
        let config = MavenConfig::parse("-Dflavor=x\n-Dempty=\n");
        let env = Env { activation: &activation, config: &config, basedir: dir.path() };
        let family = if cfg!(windows) {
            "windows"
        } else if cfg!(target_os = "macos") {
            "mac"
        } else {
            "unix"
        };
        let cases = [
            ("<property><name>flavor</name></property>".to_owned(), true),
            ("<property><name>!flavor</name></property>".into(), false),
            ("<property><name>flavor</name><value>x</value></property>".into(), true),
            ("<property><name>flavor</name><value>!x</value></property>".into(), false),
            ("<property><name>empty</name></property>".into(), false),
            ("<property><name>!unset</name></property>".into(), true),
            (format!("<os><family>{family}</family></os>"), true),
            (format!("<os><family>!{family}</family></os>"), false),
            ("<os><family>os/400</family></os>".into(), false),
            (format!("<os><arch>{}</arch></os>", os_arch()), true),
            // Maven compares what Java reports (`Mac OS X`, `aarch64`), not other spellings.
            (format!("<os><name>{}</name></os>", os_name()), true),
            ("<os><name>macos</name></os>".into(), false),
            ("<os><arch>arm64</arch></os>".into(), false),
            ("<os/>".into(), false),
            ("<file><exists>present</exists></file>".into(), true),
            ("<file><missing>${basedir}/absent</missing></file>".into(), true),
            ("<file/>".into(), false),
            ("<jdk>[17,)</jdk>".into(), true),
            ("<jdk></jdk>".into(), true),
            (format!("<os><family>{family}</family></os><jdk>[30,)</jdk>"), false),
        ];
        for (activation, expected) in cases {
            assert_eq!(holds(&env, &activation), expected, "{activation}");
        }
    }

    #[test]
    fn a_profile_turned_off_stays_off_and_active_by_default_ones_step_aside() {
        let ps = profiles(
            "<profile><id>dev</id><activation><activeByDefault>true</activeByDefault></activation></profile>\
             <profile><id>ci</id></profile>",
        );
        let config = MavenConfig::default();
        let none = [false, false];
        let select = |profiles: &[&str], choices: &[&str], implicit: bool| {
            let activation = ProfileActivation {
                profiles: profiles.iter().map(|p| p.to_string()).collect(),
                choices: choices.iter().map(|p| p.to_string()).collect(),
                jdk: None,
            };
            let env = Env { activation: &activation, config: &config, basedir: Path::new("/") };
            if implicit { env.implicit(&ps, &none) } else { env.select(&ps, &none, None) }
        };
        assert_eq!(select(&[], &[], false), [true, false]);
        assert_eq!(select(&[], &["ci"], false), [false, true]);
        assert_eq!(select(&[], &["ci", "dev"], false), [true, true]);
        // Turned off by the tool window while Settings turn it on: off, whatever the order.
        assert_eq!(select(&["ci"], &["!ci"], false), [true, false]);
        // Still on unless the tool window turns it off, so it keeps passing `-P!ci`.
        assert_eq!(select(&["ci"], &["!ci"], true), [true, true]);
    }
}
