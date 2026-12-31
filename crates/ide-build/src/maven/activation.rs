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
    /// Full `java.version` of the JVM running Maven, including the patch level for JDK ranges.
    pub jdk: Option<String>,
}

impl ProfileActivation {
    /// For the builds under `root`, with the Maven tool window's `choices`.
    pub fn new(
        root: &Path,
        settings: &ide_core::settings::MavenSettings,
        choices: &[String],
        jdk: Option<String>,
    ) -> Self {
        let mut profiles = settings.profiles(&[]);
        if let Some(file) = super::user_settings_file(root, settings) {
            profiles.extend(super::settings_active_profiles(&file));
        }
        Self { profiles, choices: choices.to_vec(), jdk }
    }

    /// JDK major version used to derive the defaults for `java.specification.version` and `java.class.version`.
    fn jdk_major(&self) -> Option<u32> {
        super::java_version(self.jdk.as_deref()?.split(['-', '+', '_']).next()?)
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

pub(crate) use ide_core::maven_config::MavenConfig;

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

    /// The file whose presence or absence is a condition, as written.
    pub(crate) fn file(&self) -> Option<&str> {
        let file = self.file.as_ref()?;
        file.exists.as_deref().or(file.missing.as_deref())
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
    /// Maven 3.9 exposes the current module's packaging to property activation in parent POMs.
    pub(crate) packaging: &'a str,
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
        let jdk_major = self.activation.jdk_major();
        let mut props: HashMap<String, String> = [
            "os.name",
            "os.arch",
            "user.home",
            "java.specification.version",
            "java.class.version",
            "file.separator",
            "path.separator",
        ]
        .into_iter()
        .filter_map(|k| Some((k.to_owned(), system_property(k, jdk_major)?)))
        .collect();
        props.insert("packaging".into(), self.packaging.to_owned());
        self.config.apply_properties(&mut props);
        props.extend(properties.iter().cloned());
        let basedir = self.basedir.to_string_lossy().into_owned();
        props.insert("project.basedir".into(), basedir.clone());
        props.insert("basedir".into(), basedir);
        props
    }

    /// Record resolved ranges for sync with the same properties used before profiles are active.
    pub(super) fn matching_jdks(&self, pom: &super::RawPom) -> impl Iterator<Item = String> {
        let mut props = None;
        pom.profiles.iter().filter_map(move |profile| {
            let spec = profile.activation.jdk.as_deref()?;
            let spec = interpolate(spec, props.get_or_insert_with(|| self.interpolation(&pom.properties)));
            jdk_matches(&spec, self.activation.jdk.as_deref()).then_some(spec)
        })
    }

    /// Since Maven 3.2.2 every condition present has to hold, and one at least has to be present.
    fn holds(&self, a: &Activation, props: &HashMap<String, String>, files: &mut Vec<PathBuf>) -> bool {
        let jdk = self.activation.jdk.as_deref();
        let results = [
            a.jdk.as_ref().map(|spec| {
                let spec = interpolate(spec, props);
                jdk.is_some() && (spec.is_empty() || jdk_matches(&spec, jdk))
            }),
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
        let actual = self
            .config
            .properties
            .get(name)
            .cloned()
            .or_else(|| (name == "packaging").then(|| self.packaging.to_owned()))
            .or_else(|| system_property(name, self.activation.jdk_major()));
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
        let mut path = interpolate(path, props);
        // The launcher finds the build root by walking up to .mvn, just as it does for maven.config.
        const ROOT: &str = "${maven.multiModuleProjectDirectory}";
        if path.contains(ROOT)
            && let Some(root) = MavenConfig::file(self.basedir).parent().and_then(Path::parent)
        {
            path = path.replace(ROOT, &root.to_string_lossy());
        }
        let path = crate::gradle::normalize(&self.basedir.join(path));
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
fn system_property(name: &str, jdk: Option<u32>) -> Option<String> {
    if let Some(var) = name.strip_prefix("env.") {
        return std::env::var(var).ok();
    }
    match name {
        "os.name" => Some(os_name().to_owned()),
        "os.arch" => Some(os_arch().to_owned()),
        "file.separator" => Some(std::path::MAIN_SEPARATOR_STR.to_owned()),
        "path.separator" => Some(if cfg!(windows) { ";" } else { ":" }.to_owned()),
        "user.home" => dirs::home_dir().map(|home| home.to_string_lossy().into_owned()),
        // Java 8 reports 52.0, and each feature release increments the class file major version.
        "java.class.version" => Some(format!("{}.0", jdk?.checked_add(44)?)),
        "java.specification.version" => {
            let version = jdk?;
            Some(if version <= 8 { format!("1.{version}") } else { version.to_string() })
        }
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
    fn profile_activation_uses_jvm_separators_unless_overridden() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("marker"), "").unwrap();
        let activation = ProfileActivation::default();
        let config = MavenConfig::default();
        let env = Env { activation: &activation, config: &config, basedir: dir.path(), packaging: "jar" };
        let (file, path) = if cfg!(windows) { ("\\", ";") } else { ("/", ":") };
        let path_condition = format!("<property><name>path.separator</name><value>{path}</value></property>");
        assert!(holds(&env, &format!("<property><name>file.separator</name><value>{file}</value></property>")));
        assert!(holds(&env, &path_condition));
        assert!(holds(&env, "<file><exists>${basedir}${file.separator}marker</exists></file>"));

        let override_config = MavenConfig::parse("-Dpath.separator=override");
        assert!(!holds(&Env { config: &override_config, ..env }, &path_condition));
    }

    #[test]
    fn class_version_activates_profiles_for_the_maven_jdk() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("marker-69.0"), "").unwrap();
        let active = |jdk: Option<&str>, options, condition| {
            let activation = ProfileActivation { jdk: jdk.map(str::to_owned), ..Default::default() };
            let config = MavenConfig::parse(options);
            holds(&Env { activation: &activation, config: &config, basedir: dir.path(), packaging: "pom" }, condition)
        };
        let legacy = "<property><name>java.class.version</name><value>52.0</value></property>";
        let file = "<file><exists>${basedir}/marker-${java.class.version}</exists></file>";
        assert!(active(Some("1.8.0_372"), "", legacy));
        assert!(!active(Some("25.0.1"), "", legacy));
        assert!(!active(None, "", legacy));
        assert!(active(Some("25.0.1"), "", file));
        assert!(active(Some("25.0.1"), "-Djava.class.version=52.0", legacy));
        assert!(!active(Some("25.0.1"), "-Djava.class.version=52.0", file));

        let combined = "<jdk>[17.0.10,18)</jdk><property><name>java.class.version</name><value>61.0</value></property>";
        assert!(active(Some("17.0.10"), "", combined));
        assert!(!active(Some("17.0.9"), "", combined));
    }

    #[test]
    fn conditions_hold_as_mavens_activators_decide() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("present")).unwrap();
        let activation = ProfileActivation { jdk: Some("21.0.4".into()), ..Default::default() };
        let config = MavenConfig::parse("-Dflavor=x\n-Dempty=\n");
        let env = Env { activation: &activation, config: &config, basedir: dir.path(), packaging: "jar" };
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
            let env = Env { activation: &activation, config: &config, basedir: Path::new("/"), packaging: "jar" };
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
