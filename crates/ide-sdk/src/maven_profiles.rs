//! Maven profiles for the Java language servers. java-analyzer takes them as `mvn -P` does
//! (`maven.profiles`). jdtls (m2e) has no setting for the
//! profiles a project is imported with; it takes them from `<activeProfiles>` of the
//! user `settings.xml`. The profiles chosen in the Maven tool window are therefore
//! passed as a copy of the user's settings with those profiles activated.

use ide_core::settings::Settings;
use ide_language::LanguageServerConfig;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const PREFIX: &str = "jdtls-maven-settings-";

/// Points jdtls at a user `settings.xml` activating `profiles` (`-P` entries of the
/// last Maven sync), combined with Settings profiles and written to `dir`. Through `settings`, so a running server
/// re-imports its Maven projects instead of restarting. `!id` entries can't be
/// expressed in `settings.xml` and are left to the POMs' own activation. A local repository that
/// only the project's Maven options name reaches m2e the same way.
pub fn configure_jdtls(cfg: &mut LanguageServerConfig, root: &Path, s: &Settings, profiles: &[String], dir: &Path) {
    if cfg.name != "jdtls" {
        return;
    }
    let profiles = s.languages.java.maven.profiles(profiles);
    let active: Vec<&str> = profiles.iter().map(String::as_str).filter(|p| !p.starts_with(['!', '-'])).collect();
    let own_repository = s.languages.java.maven.local_repository.trim().is_empty()
        && crate::apply::project_maven_repository(root).is_some();
    let needed = !active.is_empty() || own_repository;
    let Some(file) = needed.then(|| write_settings(root, s, &active, dir)).flatten() else {
        remove_generated(dir, None);
        return;
    };
    let layer = json!({ "java": { "configuration": { "maven": { "userSettings": file.to_string_lossy() } } } });
    match &mut cfg.settings {
        Some(settings) => merge(settings, layer),
        None => cfg.settings = Some(layer),
    }
}

/// Passes the same profiles to java-analyzer, `!id` entries included. Through `settings`, so a
/// running server re-imports instead of restarting. Servers without the option ignore it.
pub fn configure_java_analyzer(cfg: &mut LanguageServerConfig, root: &Path, s: &Settings, profiles: &[String]) {
    if cfg.name != "java-analyzer" {
        return;
    }
    let profiles = s.languages.java.maven.profiles(profiles);
    let settings = crate::apply::maven_user_settings_for_java_analyzer(root, s);
    if profiles.is_empty() && settings.is_none() {
        return;
    }
    let mut maven = serde_json::Map::new();
    if !profiles.is_empty() {
        maven.insert("profiles".into(), json!(profiles));
    }
    if let Some(settings) = settings {
        maven.insert("settings".into(), json!(settings.to_string_lossy()));
    }
    let layer = json!({ "maven": Value::Object(maven) });
    match &mut cfg.settings {
        Some(settings) => merge(settings, layer),
        None => cfg.settings = Some(layer),
    }
}

/// The Maven tool window's offline mode of the last sync, for jdtls (m2e) too: without it the
/// import keeps downloading from the repositories while `mvn` runs with `-o`.
pub fn configure_offline(cfg: &mut LanguageServerConfig, offline: bool) {
    if cfg.name != "jdtls" {
        return;
    }
    let layer = json!({ "java": { "import": { "maven": { "offline": { "enabled": offline } } } } });
    match &mut cfg.settings {
        Some(settings) => merge(settings, layer),
        None => cfg.settings = Some(layer),
    }
}

/// The user settings m2e reads (Settings › Maven, else the one `.mvn/maven.config` names, else
/// `~/.m2/settings.xml`, with the configured local repository) with `active` added to
/// `<activeProfiles>`. Named after its content: m2e reloads a settings file only when the
/// configured path changes.
fn write_settings(root: &Path, s: &Settings, active: &[&str], dir: &Path) -> Option<PathBuf> {
    let (_, base) = crate::apply::m2e_user_settings(root, s, &crate::home_dir().unwrap_or_default());
    let text = if active.is_empty() { Some(base) } else { with_active_profiles(&base, active) };
    let Some(text) = text else {
        tracing::warn!("Maven profiles not passed to jdtls: the user settings.xml has no <settings> element");
        return None;
    };
    let mut hash = 0xcbf29ce484222325u64;
    for byte in text.bytes() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
    }
    let file = dir.join(format!("{PREFIX}{hash:016x}.xml"));
    if !file.is_file() {
        let written = std::fs::create_dir_all(dir).and_then(|()| std::fs::write(&file, &text));
        if let Err(e) = written {
            tracing::warn!("Maven profiles not passed to jdtls: {}: {e}", file.display());
            return None;
        }
    }
    remove_generated(dir, Some(&file));
    Some(file)
}

/// Deletes the settings files written for earlier profile choices.
fn remove_generated(dir: &Path, keep: Option<&Path>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let generated = path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(PREFIX));
        if generated && Some(path.as_path()) != keep {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// `text` (a `settings.xml`) with `ids` appended to its `<activeProfiles>`, created
/// when missing; `None` when there is no `<settings>` element to add it to.
pub fn with_active_profiles(text: &str, ids: &[&str]) -> Option<String> {
    let entries: String = ids.iter().map(|id| format!("    <activeProfile>{}</activeProfile>\n", escape(id))).collect();
    let masked = mask_comments(text);
    if let Some(start) = find_tag(&masked, "<activeProfiles", 0) {
        let end = start + masked[start..].find('>')?;
        if masked[..end].ends_with('/') {
            let element = format!("<activeProfiles>\n{entries}  </activeProfiles>");
            return Some(format!("{}{element}{}", &text[..start], &text[end + 1..]));
        }
        let close = end + masked[end..].find("</activeProfiles")?;
        return Some(format!("{}\n{entries}  {}", text[..close].trim_end(), &text[close..]));
    }
    let close = masked.rfind("</settings")?;
    let element = format!("  <activeProfiles>\n{entries}  </activeProfiles>\n");
    Some(format!("{}\n{element}{}", text[..close].trim_end(), &text[close..]))
}

/// Start of the element `open` (`<name`), not a longer name sharing its prefix.
pub(crate) fn find_tag(masked: &str, open: &str, from: usize) -> Option<usize> {
    let mut at = from;
    while let Some(i) = masked[at..].find(open) {
        let start = at + i;
        let next = masked[start + open.len()..].chars().next();
        if next.is_some_and(|c| c == '>' || c == '/' || c.is_whitespace()) {
            return Some(start);
        }
        at = start + open.len();
    }
    None
}

/// `text` with comments and CDATA blanked out, byte offsets unchanged.
pub(crate) fn mask_comments(text: &str) -> String {
    let mut out = text.as_bytes().to_vec();
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        let (open, close) = match (rest.find("<!--"), rest.find("<![CDATA[")) {
            (Some(c), Some(d)) if d < c => (d, "]]>"),
            (Some(c), _) => (c, "-->"),
            (None, Some(d)) => (d, "]]>"),
            (None, None) => break,
        };
        let start = at + open;
        let end = text[start..].find(close).map_or(text.len(), |i| start + i + close.len());
        out[start..end].fill(b' ');
        at = end;
    }
    String::from_utf8(out).unwrap_or_default()
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn merge(base: &mut Value, layer: Value) {
    match (base, layer) {
        (Value::Object(base), Value::Object(layer)) => {
            for (k, v) in layer {
                match base.get_mut(&k) {
                    Some(existing) => merge(existing, v),
                    None => {
                        base.insert(k, v);
                    }
                }
            }
        }
        (base, layer) => *base = layer,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jdtls() -> LanguageServerConfig {
        serde_json::from_value(json!({ "name": "jdtls", "command": "jdtls" })).unwrap()
    }

    fn user_settings(cfg: &LanguageServerConfig) -> Option<String> {
        cfg.settings.as_ref()?.pointer("/java/configuration/maven/userSettings")?.as_str().map(Into::into)
    }

    #[test]
    fn adds_profiles_to_every_shape_of_settings_xml() {
        let ids = ["native", "本地"];
        let added = "<activeProfile>native</activeProfile>\n    <activeProfile>本地</activeProfile>";
        for (text, keeps) in [
            ("<settings>\n</settings>\n", ""),
            ("<settings><mirrors><mirror><id>m</id></mirror></mirrors></settings>", "<mirror><id>m</id></mirror>"),
            (
                "<settings>\n  <activeProfiles>\n    <activeProfile>nexus</activeProfile>\n  </activeProfiles>\n</settings>",
                "<activeProfile>nexus</activeProfile>",
            ),
            ("<settings><activeProfiles/></settings>", ""),
            ("<settings><activeProfiles /></settings>", ""),
            // Commented-out elements are not where the profiles go.
            (
                "<settings>\n<!-- <activeProfiles></activeProfiles> </settings> -->\n</settings>",
                "<!-- <activeProfiles></activeProfiles> </settings> -->",
            ),
            (
                "<?xml version=\"1.0\"?>\n<settings xmlns=\"http://maven.apache.org/SETTINGS/1.0.0\"><activeProfilesX/></settings>",
                "<activeProfilesX/>",
            ),
        ] {
            let out = with_active_profiles(text, &ids).unwrap_or_else(|| panic!("{text}"));
            assert!(out.contains(added), "{text}\n→\n{out}");
            assert!(out.contains(keeps), "{text}\n→\n{out}");
            let out = if keeps.starts_with("<!--") { out.replace(keeps, "") } else { out };
            assert_eq!(out.matches("<activeProfiles>").count(), 1, "{text}\n→\n{out}");
            let close = out.find("</activeProfiles>").unwrap();
            assert!(close < out.rfind("</settings>").unwrap(), "{out}");
            assert!(out.find(added).unwrap() < close, "{out}");
        }
        assert_eq!(with_active_profiles("<settings/>", &ids), None);
        assert!(with_active_profiles("<settings></settings>", &["a&b"]).unwrap().contains("a&amp;b"));
    }

    #[test]
    fn jdtls_combines_settings_profiles_and_checkbox_choices() {
        let tmp = tempfile::tempdir().unwrap();
        let mut s = Settings::default();
        s.languages.java.maven.user_settings = "config files/settings.xml".into();
        s.languages.java.maven.active_profiles = " +a, +c, !d, a ".into();
        std::fs::create_dir_all(tmp.path().join("config files")).unwrap();
        std::fs::write(tmp.path().join("config files/settings.xml"), "<settings><mirrors/></settings>").unwrap();
        let mut cfg = jdtls();
        configure_jdtls(&mut cfg, tmp.path(), &s, &["b".into(), "!c".into(), "d".into()], &tmp.path().join("cache"));
        let text = std::fs::read_to_string(user_settings(&cfg).unwrap()).unwrap();
        assert!(text.contains("<mirrors/>"));
        assert!(!text.contains("<activeProfile>+"), "{text}");
        assert_eq!(text.matches("<activeProfile>a</activeProfile>").count(), 1);
        assert!(text.contains("<activeProfile>b</activeProfile>"));
        assert!(!text.contains("<activeProfile>c</activeProfile>"));
        assert!(!text.contains("<activeProfile>d</activeProfile>"));

        let mut cfg = jdtls();
        configure_jdtls(&mut cfg, tmp.path(), &s, &[], &tmp.path().join("cache"));
        let text = std::fs::read_to_string(user_settings(&cfg).unwrap()).unwrap();
        assert!(text.contains("<activeProfile>a</activeProfile>"));
        assert!(text.contains("<activeProfile>c</activeProfile>"));
    }

    #[test]
    fn java_analyzer_takes_the_selected_profiles_as_maven_does() {
        let mut s = Settings::default();
        s.languages.java.maven.active_profiles = "a".into();
        let mut cfg: LanguageServerConfig =
            serde_json::from_value(json!({ "name": "java-analyzer", "command": "java-analyzer" })).unwrap();
        cfg.settings = Some(json!({ "maven": { "useCli": false } }));
        configure_java_analyzer(&mut cfg, Path::new("/project"), &s, &["test".into(), "!dev".into()]);
        assert_eq!(cfg.settings.unwrap(), json!({ "maven": { "useCli": false, "profiles": ["a", "test", "!dev"] } }));

        // Nothing selected leaves the option out: the server goes back to its default.
        let mut cfg = LanguageServerConfig { settings: None, ..jdtls() };
        cfg.name = "java-analyzer".into();
        configure_java_analyzer(&mut cfg, Path::new("/project"), &Settings::default(), &[]);
        assert_eq!(cfg.settings, None);
    }

    #[test]
    fn java_analyzer_uses_the_maven_settings_for_dependency_resolution() {
        let tmp = tempfile::tempdir().unwrap();
        let user = tmp.path().join("custom-settings.xml");
        std::fs::write(&user, "<settings><mirrors><mirror><id>company</id></mirror></mirrors></settings>").unwrap();
        let mut s = Settings::default();
        s.languages.java.maven.user_settings = user.to_string_lossy().into_owned();

        let mut cfg: LanguageServerConfig =
            serde_json::from_value(json!({ "name": "java-analyzer", "command": "java-analyzer" })).unwrap();
        configure_java_analyzer(&mut cfg, tmp.path(), &s, &[]);
        assert_eq!(
            cfg.settings.as_ref().unwrap().pointer("/maven/settings").and_then(Value::as_str),
            Some(user.to_string_lossy().as_ref()),
        );

        // A Settings › Maven local-repository override must not discard mirrors or credentials.
        let repo = tmp.path().join("custom-repository");
        s.languages.java.maven.local_repository = repo.to_string_lossy().into_owned();
        let mut cfg: LanguageServerConfig =
            serde_json::from_value(json!({ "name": "java-analyzer", "command": "java-analyzer" })).unwrap();
        configure_java_analyzer(&mut cfg, tmp.path(), &s, &[]);
        let derived =
            PathBuf::from(cfg.settings.as_ref().unwrap().pointer("/maven/settings").and_then(Value::as_str).unwrap());
        assert_ne!(derived, user);
        let text = std::fs::read_to_string(derived).unwrap();
        assert!(text.contains("<mirror><id>company</id></mirror>"), "{text}");
        assert!(text.contains(&format!("<localRepository>{}</localRepository>", repo.to_string_lossy())), "{text}");
    }

    #[test]
    fn jdtls_imports_offline_when_the_last_sync_was_offline() {
        let offline = |cfg: &LanguageServerConfig| {
            cfg.settings.as_ref().and_then(|s| s.pointer("/java/import/maven/offline/enabled")).cloned()
        };
        for value in [true, false] {
            let mut cfg = jdtls();
            cfg.settings = Some(json!({ "java": { "import": { "maven": { "enabled": true } } } }));
            configure_offline(&mut cfg, value);
            assert_eq!(offline(&cfg), Some(json!(value)), "explicit, so turning it off reaches a running server");
            assert_eq!(cfg.settings.as_ref().unwrap().pointer("/java/import/maven/enabled"), Some(&json!(true)));
        }
        let mut other: LanguageServerConfig =
            serde_json::from_value(json!({ "name": "kotlin-lsp", "command": "kotlin-lsp" })).unwrap();
        configure_offline(&mut other, true);
        assert_eq!(other.settings, None);
    }

    #[test]
    fn jdtls_imports_with_the_synced_profiles() {
        let tmp = crate::tests::folder_without_maven_options();
        let user = tmp.path().join("user-settings.xml");
        std::fs::write(&user, "<settings><localRepository>/repo</localRepository></settings>").unwrap();
        let mut s = Settings::default();
        s.languages.java.maven.user_settings = user.to_string_lossy().into_owned();
        let dir = tmp.path().join("build");
        let profiles = |p: &[&str]| p.iter().map(|s| s.to_string()).collect::<Vec<_>>();

        let mut cfg = jdtls();
        configure_jdtls(&mut cfg, tmp.path(), &s, &profiles(&["native", "!dev", "本地"]), &dir);
        let first = user_settings(&cfg).expect("generated settings");
        let text = std::fs::read_to_string(&first).unwrap();
        assert!(text.contains("<localRepository>/repo</localRepository>"), "{text}");
        assert!(
            text.contains("<activeProfile>native</activeProfile>")
                && text.contains("<activeProfile>本地</activeProfile>")
        );
        assert!(!text.contains("dev"), "deactivations are not activations: {text}");

        // Same choice → same file; another choice → another path (m2e reloads on a new path).
        let mut again = jdtls();
        configure_jdtls(&mut again, tmp.path(), &s, &profiles(&["native", "本地"]), &dir);
        assert_eq!(user_settings(&again).as_deref(), Some(first.as_str()));
        let mut other = jdtls();
        configure_jdtls(&mut other, tmp.path(), &s, &profiles(&["pro"]), &dir);
        let second = user_settings(&other).unwrap();
        assert_ne!(second, first);
        assert!(!Path::new(&first).exists(), "the previous file is removed");

        // No profile (or only deactivations) → the user's settings as configured.
        for none in [&[][..], &["!dev"][..]] {
            let mut plain = jdtls();
            configure_jdtls(&mut plain, tmp.path(), &s, &profiles(none), &dir);
            assert_eq!(user_settings(&plain), None);
        }
        assert!(!Path::new(&second).exists());

        // The local repository of Settings › Maven stays in the copy (#1739).
        s.languages.java.maven.local_repository = tmp.path().join("configured").to_string_lossy().into_owned();
        let mut cfg = jdtls();
        configure_jdtls(&mut cfg, tmp.path(), &s, &profiles(&["native"]), &dir);
        let text = std::fs::read_to_string(user_settings(&cfg).unwrap()).unwrap();
        let expected =
            format!("<localRepository>{}</localRepository>", tmp.path().join("configured").to_string_lossy());
        assert!(text.contains(&expected) && !text.contains("/repo<"), "{text}");

        let mut other_server: LanguageServerConfig =
            serde_json::from_value(json!({ "name": "kotlin-lsp", "command": "kotlin-lsp" })).unwrap();
        configure_jdtls(&mut other_server, tmp.path(), &s, &profiles(&["native"]), &dir);
        assert_eq!(other_server.settings, None);
    }
}
