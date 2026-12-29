//! The Maven Archetype generator's catalog: the official archetypes built in, the user's
//! `archetype-catalog.xml` files and the one Maven Central serves, merged into the `archetype`
//! choice of `generators/maven-archetype.toml`. The project itself comes from the generator's
//! `mvn archetype:generate` step, which reads the chosen coordinates with `part:0`/`part:1`/`part:2`.

use crate::model::{ChoiceOption, Field, FieldKind, Values};
use ide_core::{CancellationToken, IdeResult};
use ide_tools::Http;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The catalog on Maven Central lists every version of every archetype (≈19 MB). It is fetched at
/// most this often, and the deduped result is cached under the user cache directory meanwhile.
const REMOTE: &str = "https://repo.maven.apache.org/maven2/archetype-catalog.xml";
const REMOTE_CACHE_FOR: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_CATALOG_BYTES: u64 = 48 * 1024 * 1024;
const CACHE_FILE: &str = "maven-archetypes.json";

/// The value of the "Custom…" option: no catalog entry, the coordinates come from the
/// `archetype-group`/`archetype-artifact`/`archetype-version` fields shown alongside it.
pub(crate) const CUSTOM: &str = "";

/// The archetypes offered before any catalog is read, `groupId:artifactId:version` and what they
/// generate. The same list backs the fixed `archetype` options of `generators/maven-archetype.toml`.
pub(crate) const POPULAR: &[(&str, &str)] = &[
    (
        "org.apache.maven.archetypes:maven-archetype-quickstart:1.5",
        "An archetype that contains a sample Maven project.",
    ),
    (
        "org.apache.maven.archetypes:maven-archetype-webapp:1.5",
        "An archetype that contains a sample Maven WAR project.",
    ),
    (
        "org.apache.maven.archetypes:maven-archetype-j2ee-simple:1.5",
        "An archetype that contains a simple J2EE application.",
    ),
    ("org.apache.maven.archetypes:maven-archetype-simple:1.5", "An archetype that contains a simple Maven project."),
    ("org.apache.maven.archetypes:maven-archetype-site:1.5", "An archetype that contains a sample Maven site."),
    ("org.apache.maven.archetypes:maven-archetype-site-simple:1.5", "An archetype that contains a sample Maven site."),
    ("org.apache.maven.archetypes:maven-archetype-plugin:1.5", "An archetype that contains a sample Maven plugin."),
    ("org.apache.maven.archetypes:maven-archetype-portlet:1.5", "An archetype that contains a sample JSR-268 Portlet."),
];

/// An archetype catalog entry. Several versions of one `groupId:artifactId` collapse to the newest.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct Archetype {
    pub group: String,
    pub artifact: String,
    pub version: String,
    pub description: String,
}

impl Archetype {
    /// The field value: `groupId:artifactId:version`, which `part:0`/`part:1`/`part:2` split up.
    pub fn coordinates(&self) -> String {
        format!("{}:{}:{}", self.group, self.artifact, self.version)
    }
}

/// The `archetype` choice options: "Custom…" first so it stays reachable above thousands of
/// Maven Central entries, then the built-in popular archetypes in curated order, then the rest.
pub(crate) fn options(archetypes: &[Archetype]) -> Vec<ChoiceOption> {
    let popular_order = |a: &Archetype| {
        POPULAR.iter().position(|(coords, _)| {
            let mut parts = coords.split(':');
            parts.next() == Some(a.group.as_str()) && parts.next() == Some(a.artifact.as_str())
        })
    };
    let mut ordered: Vec<&Archetype> = archetypes.iter().collect();
    ordered.sort_by_key(|a| (popular_order(a).is_none(), popular_order(a).unwrap_or(usize::MAX)));
    let mut out = Vec::with_capacity(ordered.len() + 1);
    out.push(ChoiceOption { value: CUSTOM.to_owned(), label: "Custom…".to_owned() });
    out.extend(ordered.into_iter().map(|a| ChoiceOption { value: a.coordinates(), label: label(a) }));
    out
}

fn label(a: &Archetype) -> String {
    let head = format!("{} {} ({})", a.artifact, a.version, a.group);
    let description = one_line(&a.description);
    if description.is_empty() { head } else { format!("{head} — {}", truncate(&description, 72)) }
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let cut: String = text.chars().take(max.saturating_sub(1)).collect();
    format!("{cut}…")
}

/// `archetype-catalog.xml` text → entries. Malformed documents and entries without coordinates
/// are skipped; the schema is `archetype-catalog/archetypes/archetype/{groupId,artifactId,…}`.
pub(crate) fn parse_catalog(text: &str) -> Vec<Archetype> {
    let Ok(doc) = roxmltree::Document::parse(text) else { return Vec::new() };
    let mut out = Vec::new();
    for node in doc.descendants().filter(|n| n.has_tag_name("archetype")) {
        let text_of = |tag: &str| {
            node.children()
                .find(|c| c.has_tag_name(tag))
                .and_then(|c| c.text())
                .map(|t| t.trim().to_owned())
                .unwrap_or_default()
        };
        let (group, artifact, version) = (text_of("groupId"), text_of("artifactId"), text_of("version"));
        if group.is_empty() || artifact.is_empty() || version.is_empty() {
            continue;
        }
        out.push(Archetype { group, artifact, version, description: one_line(&text_of("description")) });
    }
    out
}

/// Newest entries of `sets` in order, one per `groupId:artifactId`, sorted by coordinates.
/// A later set wins when it has the newer version of the same archetype.
pub(crate) fn merge(sets: Vec<Vec<Archetype>>) -> Vec<Archetype> {
    let mut by_key: BTreeMap<(String, String), Archetype> = BTreeMap::new();
    for archetype in sets.into_iter().flatten() {
        let key = (archetype.group.clone(), archetype.artifact.clone());
        match by_key.get(&key) {
            Some(known) if !newer(&archetype.version, &known.version) => {}
            _ => {
                by_key.insert(key, archetype);
            }
        }
    }
    by_key.into_values().collect()
}

/// Whether `a` names a later version than `b` (numeric parts; lexicographic on ties).
/// A trailing non-numeric qualifier (`-rc.1`, `-SNAPSHOT`) is a pre-release, so the shorter
/// release is newer: `2.0` beats `2.0-rc.1`, while `2.0-rc.1` beats `2.0-rc.0`.
fn newer(a: &str, b: &str) -> bool {
    let a: Vec<&str> = a.split(['.', '-', '+']).filter(|s| !s.is_empty()).collect();
    let b: Vec<&str> = b.split(['.', '-', '+']).filter(|s| !s.is_empty()).collect();
    for i in 0..a.len().max(b.len()) {
        match (a.get(i).copied(), b.get(i).copied()) {
            (None, None) => break,
            (Some(x), None) => return x.parse::<u64>().is_ok(),
            (None, Some(y)) => return y.parse::<u64>().is_err(),
            (Some(x), Some(y)) => match (x.parse::<u64>(), y.parse::<u64>()) {
                (Ok(x), Ok(y)) if x != y => return x > y,
                (Ok(_), Ok(_)) => {}
                // A numeric release segment beats a pre-release qualifier (`1.0.0` > `1.0-alpha`).
                (Ok(_), Err(_)) => return true,
                (Err(_), Ok(_)) => return false,
                (Err(_), Err(_)) if x != y => return x > y,
                (Err(_), Err(_)) => {}
            },
        }
    }
    false
}

/// The `archetype` choice: the built-in list, the user's catalog files and (when reachable, at most
/// once a day) Maven Central's. The form keeps its fixed field when this is empty, and a Central
/// failure is not an error — local and built-in archetypes still fill the list.
pub(crate) fn fields(_values: &Values, cancel: &CancellationToken) -> IdeResult<Vec<Field>> {
    let chosen = merge(vec![popular(), local_catalogs(), remote_catalogs(cancel)]);
    let options = options(&chosen);
    if chosen.is_empty() {
        return Ok(Vec::new());
    }
    let default = default_coordinates(&chosen);
    Ok(vec![Field {
        id: "archetype".into(),
        label: "Archetype:".into(),
        kind: FieldKind::Choice { options, segmented: false },
        default,
        visible: BTreeMap::new(),
        hint: String::new(),
        remember: true,
    }])
}

fn default_coordinates(chosen: &[Archetype]) -> String {
    let mut parts = POPULAR[0].0.split(':');
    let (default_group, default_artifact) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default());
    chosen
        .iter()
        .find(|a| a.group == default_group && a.artifact == default_artifact)
        .or_else(|| chosen.first())
        .map(|a| a.coordinates())
        .unwrap_or_default()
}

fn popular() -> Vec<Archetype> {
    POPULAR
        .iter()
        .filter_map(|(coordinates, description)| {
            let mut parts = coordinates.split(':');
            let (group, artifact, version) = (parts.next()?, parts.next()?, parts.next()?);
            Some(Archetype {
                group: group.to_owned(),
                artifact: artifact.to_owned(),
                version: version.to_owned(),
                description: (*description).to_owned(),
            })
        })
        .collect()
}

/// The catalog files beside the user's Maven install: `~/.m2/archetype-catalog.xml` and the one in
/// the local repository Maven uses (`~/.m2/repository` unless `settings.xml` says otherwise).
fn local_catalogs() -> Vec<Archetype> {
    let mut out = Vec::new();
    let mut paths = Vec::new();
    if let Some(home) = dirs::home_dir() {
        paths.push(home.join(".m2").join("archetype-catalog.xml"));
    }
    for repo in local_repositories() {
        paths.push(repo.join("archetype-catalog.xml"));
    }
    for path in paths {
        if let Ok(text) = std::fs::read_to_string(&path) {
            out.extend(parse_catalog(&text));
        }
    }
    out
}

/// The local repositories Maven may keep a catalog in: the default and, when it names one, the
/// `<localRepository>` of `~/.m2/settings.xml` (`${user.home}` is expanded).
fn local_repositories() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = dirs::home_dir() {
        out.push(home.join(".m2").join("repository"));
        if let Some(configured) = local_repository_of(&home.join(".m2").join("settings.xml")) {
            out.push(configured);
        }
    }
    out
}

fn local_repository_of(settings: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(settings).ok()?;
    let doc = roxmltree::Document::parse(&text).ok()?;
    let repo = doc.root_element().descendants().find(|n| n.has_tag_name("localRepository"))?.text()?.trim().to_owned();
    if repo.is_empty() {
        return None;
    }
    let expanded = match repo.strip_prefix("${user.home}").or_else(|| repo.strip_prefix("~")) {
        Some(rest) => dirs::home_dir()?.join(rest.trim_start_matches(['/', '\\'])),
        None => PathBuf::from(repo),
    };
    Some(expanded)
}

/// Maven Central's catalog: the in-memory list while it is fresh, else the cached one on disk, else
/// a download whose deduped result is cached. Missing curl or a failed download just yields the
/// built-in and local archetypes (a stale cache still counts).
fn remote_catalogs(cancel: &CancellationToken) -> Vec<Archetype> {
    type CachedCatalog = Option<(Instant, Vec<Archetype>)>;
    static LISTINGS: OnceLock<Mutex<CachedCatalog>> = OnceLock::new();
    let listings = LISTINGS.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = listings.lock()
        && let Some((at, archetypes)) = guard.as_ref()
        && at.elapsed() < REMOTE_CACHE_FOR
    {
        return archetypes.clone();
    }
    if let Some(archetypes) = read_disk_cache(REMOTE_CACHE_FOR) {
        if let Ok(mut guard) = listings.lock() {
            *guard = Some((Instant::now(), archetypes.clone()));
        }
        return archetypes;
    }
    if cancel.is_cancelled() {
        return Vec::new();
    }
    // Offline or a failed download: an expired cache is still better than built-ins alone.
    let stale = || read_disk_cache(Duration::MAX).unwrap_or_default();
    let Ok(http) = Http::new(&ide_core::process::host_var_os("PATH").unwrap_or_default()) else {
        return stale();
    };
    let text = match http.get_text_limited(REMOTE, Some(MAX_CATALOG_BYTES), cancel) {
        Ok(text) => text,
        Err(_) if cancel.is_cancelled() => return Vec::new(),
        Err(_) => return stale(),
    };
    let archetypes = merge(vec![parse_catalog(&text)]);
    if !archetypes.is_empty() {
        write_disk_cache(&archetypes);
        if let Ok(mut guard) = listings.lock() {
            *guard = Some((Instant::now(), archetypes.clone()));
        }
    }
    archetypes
}

fn read_disk_cache(max_age: Duration) -> Option<Vec<Archetype>> {
    let path = cache_path()?;
    let written = std::fs::metadata(&path).ok()?.modified().ok()?;
    if written.elapsed().unwrap_or(Duration::MAX) > max_age {
        return None;
    }
    serde_json::from_str(&std::fs::read_to_string(&path).ok()?).ok()
}

fn write_disk_cache(archetypes: &[Archetype]) {
    let Some(path) = cache_path() else { return };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(text) = serde_json::to_string(archetypes) {
        let _ = std::fs::write(&path, text);
    }
}

fn cache_path() -> Option<PathBuf> {
    Some(dirs::cache_dir()?.join("openidea").join(CACHE_FILE))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CATALOG: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<archetype-catalog>
  <archetypes>
    <archetype>
      <groupId>org.apache.maven.archetypes</groupId>
      <artifactId>maven-archetype-quickstart</artifactId>
      <version>1.4</version>
      <description>A sample Maven project.</description>
    </archetype>
    <archetype>
      <groupId>org.apache.maven.archetypes</groupId>
      <artifactId>maven-archetype-quickstart</artifactId>
      <version>1.5</version>
      <description>
        An archetype
        that contains a sample Maven project.
      </description>
    </archetype>
    <archetype>
      <groupId>com.example</groupId>
      <artifactId>acme-archetype</artifactId>
      <version>2.0</version>
    </archetype>
    <archetype>
      <artifactId>no-group</artifactId>
      <version>1.0</version>
    </archetype>
  </archetypes>
</archetype-catalog>"#;

    #[test]
    fn parses_catalog_entries_and_skips_incomplete_ones() {
        let archetypes = parse_catalog(CATALOG);
        assert_eq!(archetypes.len(), 3);
        assert_eq!(archetypes[0].group, "org.apache.maven.archetypes");
        assert_eq!(archetypes[0].artifact, "maven-archetype-quickstart");
        assert_eq!(archetypes[0].version, "1.4");
        assert_eq!(archetypes[2].description, "");
        assert!(parse_catalog("<not-a-catalog/>").is_empty());
        assert!(parse_catalog("not xml").is_empty());
    }

    #[test]
    fn merge_keeps_the_newest_version_of_each_archetype() {
        let merged = merge(vec![parse_catalog(CATALOG), popular()]);
        let quickstart =
            merged.iter().find(|a| a.artifact == "maven-archetype-quickstart").expect("quickstart in the merge");
        assert_eq!(quickstart.version, "1.5");
        // The description of the winning version, on one line.
        assert_eq!(quickstart.description, "An archetype that contains a sample Maven project.");
        assert_eq!(merged.iter().find(|a| a.artifact == "acme-archetype").map(|a| a.version.as_str()), Some("2.0"));
        assert_eq!(merged.iter().filter(|a| a.group == "org.apache.maven.archetypes").count(), POPULAR.len());
    }

    #[test]
    fn newer_compares_version_parts_numerically() {
        assert!(newer("1.5", "1.4"));
        assert!(newer("1.10", "1.9"));
        assert!(newer("1.5.1", "1.5"));
        assert!(newer("2.0-rc.1", "2.0-rc.0"));
        assert!(newer("2.0", "2.0-rc.1"));
        assert!(newer("1.5", "1.5-SNAPSHOT"));
        assert!(newer("1.0.0", "1.0-alpha"));
        assert!(newer("1.0.0", "1.0-SNAPSHOT"));
        assert!(!newer("2.0-rc.1", "2.0"));
        assert!(!newer("1.5-SNAPSHOT", "1.5"));
        assert!(!newer("1.0-alpha", "1.0.0"));
        assert!(!newer("1.0-SNAPSHOT", "1.0.0"));
        assert!(!newer("1.4", "1.4"));
        assert!(!newer("1.4", "1.5"));
    }

    #[test]
    fn default_coordinates_tracks_newer_quickstart_version() {
        let merged = merge(vec![
            popular(),
            vec![
                Archetype {
                    group: "com.acme".into(),
                    artifact: "aaa".into(),
                    version: "1.0".into(),
                    description: String::new(),
                },
                Archetype {
                    group: "org.apache.maven.archetypes".into(),
                    artifact: "maven-archetype-quickstart".into(),
                    version: "1.6".into(),
                    description: String::new(),
                },
            ],
        ]);
        assert_eq!(default_coordinates(&merged), "org.apache.maven.archetypes:maven-archetype-quickstart:1.6");
    }

    #[test]
    fn options_put_custom_and_popular_archetypes_first() {
        let merged = merge(vec![
            popular(),
            vec![
                Archetype {
                    group: "com.acme".into(),
                    artifact: "alexa-custom-skill".into(),
                    version: "1.0".into(),
                    description: "Custom skill archetype".into(),
                },
                Archetype {
                    group: "org.apache.maven.archetypes".into(),
                    artifact: "maven-archetype-quickstart".into(),
                    version: "1.6".into(),
                    description: "An archetype that contains a sample Maven project.".into(),
                },
            ],
        ]);
        let options = options(&merged);
        assert_eq!(options.len(), POPULAR.len() + 2);
        assert_eq!(options[0].value, CUSTOM);
        assert_eq!(options[0].label, "Custom…");
        assert_eq!(options[1].value, "org.apache.maven.archetypes:maven-archetype-quickstart:1.6");
        assert!(options[1].label.starts_with("maven-archetype-quickstart 1.6 (org.apache.maven.archetypes)"));
        assert!(options[1].label.ends_with("An archetype that contains a sample Maven project."));
        assert_eq!(options[2].value, POPULAR[1].0);
        assert_eq!(options.last().map(|o| o.value.as_str()), Some("com.acme:alexa-custom-skill:1.0"));
    }

    #[test]
    fn local_repository_of_expands_the_home_placeholder() {
        let dir = tempfile::tempdir().unwrap();
        let settings = dir.path().join("settings.xml");
        std::fs::write(
            &settings,
            "<settings><localRepository>${user.home}/repo-from-settings</localRepository></settings>",
        )
        .unwrap();
        let repo = local_repository_of(&settings).unwrap();
        assert!(repo.to_string_lossy().replace('\\', "/").ends_with("/repo-from-settings"));
        std::fs::write(&settings, "<settings><localRepository>/srv/m2</localRepository></settings>").unwrap();
        assert_eq!(local_repository_of(&settings), Some(PathBuf::from("/srv/m2")));
        std::fs::write(&settings, "<settings/>").unwrap();
        assert_eq!(local_repository_of(&settings), None);
    }
}
