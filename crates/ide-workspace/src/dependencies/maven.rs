//! Maven Central lookups for POM coordinate completion: the search endpoint's
//! group and artifact suggestions, and the published version metadata of one
//! artifact. The URLs and parsers are pure; the host op fetches and caches.
use serde::Deserialize;
use std::cmp::Ordering;

/// The search endpoint's `docs` of one artifact coordinate each.
#[derive(Deserialize)]
struct SearchResponse {
    #[serde(rename = "response")]
    docs: SearchDocs,
}

#[derive(Deserialize)]
struct SearchDocs {
    docs: Vec<SearchDoc>,
}

#[derive(Deserialize)]
struct SearchDoc {
    g: String,
    a: String,
    #[serde(rename = "latestVersion", default)]
    latest_version: Option<String>,
    #[serde(rename = "versionCount", default)]
    version_count: u32,
}

/// One coordinate returned by Maven Central's search endpoint (`g`, `a`, and
/// optional `latestVersion`), used for `<artifactId>` completion + backfill.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchArtifact {
    pub group_id: String,
    pub artifact_id: String,
    pub version: Option<String>,
}

/// Percent-encodes a query value; repository coordinates are ASCII words with
/// `.` and `-`, so only a few characters ever get encoded.
fn encoded(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// A coordinate part a Central query may carry: repository ids are ASCII words
/// with `.` and `-`, never whitespace, quotes or control characters.
fn part(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '~'))
}

/// The search endpoint querying the group ids matching a typed prefix
/// (`g:org.apache.ma*`), most recently updated first.
pub fn groups_url(prefix: &str) -> Option<String> {
    part(prefix, 100)
        .then(|| format!("https://search.maven.org/solrsearch/select?q=g:{}*&rows=40&wt=json", encoded(prefix)))
}

/// The search endpoint querying the artifacts of one group matching a typed
/// prefix (`g:"org.apache.maven" AND a:maven-c*`); an empty prefix asks the
/// group's artifacts without a wildcard.
pub fn artifacts_url(group: &str, prefix: &str) -> Option<String> {
    (part(group, 200) && (prefix.is_empty() || part(prefix, 100))).then(|| {
        let tail = if prefix.is_empty() { String::new() } else { format!("%20AND%20a:{}*", encoded(prefix)) };
        format!("https://search.maven.org/solrsearch/select?q=g:%22{}%22{tail}&rows=30&wt=json", encoded(group))
    })
}

/// The search endpoint querying artifacts across all groups matching a typed
/// `artifactId` prefix (`a:lombok*`), used when `<groupId>` is not filled yet.
pub fn artifacts_by_prefix_url(prefix: &str) -> Option<String> {
    part(prefix, 100)
        .then(|| format!("https://search.maven.org/solrsearch/select?q=a:{}*&rows=40&wt=json", encoded(prefix)))
}

/// Repository bases the IDE reads version metadata from.
pub const MAVEN_CENTRAL: &str = "https://repo1.maven.org/maven2";
pub const GOOGLE_MAVEN: &str = "https://dl.google.com/dl/android/maven2";
pub const GRADLE_PLUGIN_PORTAL: &str = "https://plugins.gradle.org/m2";

/// The published version metadata of one artifact under a Maven repository base.
pub fn repository_metadata_url(base: &str, group: &str, artifact: &str) -> Option<String> {
    // The group's dots are directories; an artifact id is one directory, dots and all.
    (part(group, 200) && part(artifact, 100) && artifact != "." && artifact != "..").then(|| {
        let path = group.split('.').chain([artifact]).collect::<Vec<_>>().join("/");
        format!("{}/{path}/maven-metadata.xml", base.trim_end_matches('/'))
    })
}

/// Google Maven's index of groups and, per group, its artifacts.
pub const GOOGLE_MAVEN_GROUPS_URL: &str = "https://dl.google.com/dl/android/maven2/master-index.xml";

pub fn google_artifacts_url(group: &str) -> Option<String> {
    let valid = part(group, 200) && group.split('.').all(|segment| !segment.is_empty() && part(segment, 100));
    valid.then(|| {
        let path = group.split('.').collect::<Vec<_>>().join("/");
        format!("{GOOGLE_MAVEN}/{path}/group-index.xml")
    })
}

/// The group ids listed by Google Maven's master index (self-closing elements).
pub fn parse_google_groups(text: &str) -> Vec<String> {
    self_closing_tags(text)
}

/// The artifact ids listed by one group's Google Maven index.
pub fn parse_google_artifacts(text: &str) -> Vec<String> {
    self_closing_tags(text)
}

fn self_closing_tags(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find('<') {
        rest = &rest[start + 1..];
        let Some(end) = rest.find('>') else { break };
        let tag = &rest[..end];
        rest = &rest[end + 1..];
        if tag.starts_with('/') || tag.starts_with('?') || tag.starts_with('!') {
            continue;
        }
        let trimmed = tag.trim_end();
        if !trimmed.ends_with('/') {
            continue;
        }
        let name = trimmed.trim_end_matches('/').split(|c: char| c.is_whitespace()).next().unwrap_or_default();
        if !name.is_empty()
            && name.len() <= 200
            && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            && !out.iter().any(|existing| existing == name)
        {
            out.push(name.to_owned());
        }
    }
    out
}

/// The published version metadata of one artifact on Central.
pub fn metadata_url(group: &str, artifact: &str) -> Option<String> {
    repository_metadata_url(MAVEN_CENTRAL, group, artifact)
}

/// The distinct `g` values of a search response, in the response's order (score
/// descending); `None` when the document is not the shape the endpoint answers.
pub fn parse_search_groups(text: &str) -> Option<Vec<String>> {
    let docs: SearchResponse = serde_json::from_str(text).ok()?;
    let mut out = Vec::new();
    for doc in docs.docs.docs {
        if doc.g.len() <= 200 && !out.contains(&doc.g) {
            out.push(doc.g);
        }
    }
    Some(out)
}

/// The distinct `a` values of a search response, in the response's order.
pub fn parse_search_artifacts(text: &str) -> Option<Vec<String>> {
    let docs: SearchResponse = serde_json::from_str(text).ok()?;
    let mut out = Vec::new();
    for doc in docs.docs.docs {
        if doc.a.len() <= 100 && !out.contains(&doc.a) {
            out.push(doc.a);
        }
    }
    Some(out)
}

fn clean_version(version: Option<String>) -> Option<String> {
    version.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty() && v.len() <= 100 && !v.contains('\t'))
}

/// Distinct `(artifactId, latestVersion)` pairs from a group-scoped search response,
/// in response order.
pub fn parse_search_artifacts_with_versions(text: &str) -> Option<Vec<(String, Option<String>)>> {
    let docs: SearchResponse = serde_json::from_str(text).ok()?;
    let mut out: Vec<(String, Option<String>)> = Vec::new();
    for doc in docs.docs.docs {
        if doc.a.is_empty() || doc.a.len() > 100 || doc.a.contains('\t') {
            continue;
        }
        let version = clean_version(doc.latest_version);
        if let Some((_, existing)) = out.iter_mut().find(|(a, _)| a == &doc.a) {
            if existing.is_none() {
                *existing = version;
            }
        } else {
            out.push((doc.a, version));
        }
    }
    Some(out)
}

/// Distinct `(groupId, artifactId, latestVersion)` coordinates from a cross-group
/// `a:<prefix>*` search response, ranking exact `artifactId == prefix` matches and
/// more widely released artifacts (`versionCount`) first.
pub fn parse_search_artifact_entries(text: &str, prefix: &str) -> Option<Vec<SearchArtifact>> {
    let docs: SearchResponse = serde_json::from_str(text).ok()?;
    let mut entries: Vec<(bool, u32, usize, SearchArtifact)> = Vec::new();
    let mut seen: std::collections::HashSet<(String, String)> = std::collections::HashSet::new();
    for (idx, doc) in docs.docs.docs.into_iter().enumerate() {
        if doc.g.is_empty()
            || doc.g.len() > 200
            || doc.g.contains('\t')
            || doc.a.is_empty()
            || doc.a.len() > 100
            || doc.a.contains('\t')
        {
            continue;
        }
        if !seen.insert((doc.g.clone(), doc.a.clone())) {
            continue;
        }
        let exact = doc.a == prefix;
        entries.push((
            exact,
            doc.version_count,
            idx,
            SearchArtifact { group_id: doc.g, artifact_id: doc.a, version: clean_version(doc.latest_version) },
        ));
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)).then_with(|| a.2.cmp(&b.2)));
    Some(entries.into_iter().map(|(_, _, _, item)| item).collect())
}

/// Encodes `(artifactId, latestVersion)` into one `VersionCache` string entry
/// (plain `artifactId` remains valid when decoded).
pub fn encode_artifact_version(artifact: &str, version: Option<&str>) -> String {
    match version {
        Some(v) if !v.is_empty() => format!("{artifact}\t{v}"),
        _ => artifact.to_owned(),
    }
}

/// Decodes a `VersionCache` string written by [`encode_artifact_version`] (or legacy plain `artifactId`).
pub fn decode_artifact_version(entry: &str) -> (&str, Option<&str>) {
    match entry.split_once('\t') {
        Some((artifact, version)) if !version.is_empty() => (artifact, Some(version)),
        Some((artifact, _)) => (artifact, None),
        None => (entry, None),
    }
}

/// Encodes a [`SearchArtifact`] into one `VersionCache` string entry.
pub fn encode_artifact_entry(item: &SearchArtifact) -> String {
    match item.version.as_deref() {
        Some(v) if !v.is_empty() => format!("{}\t{}\t{v}", item.group_id, item.artifact_id),
        _ => format!("{}\t{}", item.group_id, item.artifact_id),
    }
}

/// Decodes a `VersionCache` string written by [`encode_artifact_entry`].
pub fn decode_artifact_entry(entry: &str) -> Option<SearchArtifact> {
    let mut parts = entry.split('\t');
    let group_id = parts.next().filter(|s| !s.is_empty())?.to_owned();
    let artifact_id = parts.next().filter(|s| !s.is_empty())?.to_owned();
    let version = parts.next().filter(|s| !s.is_empty()).map(str::to_owned);
    Some(SearchArtifact { group_id, artifact_id, version })
}

/// The `<versions>` of an artifact's `maven-metadata.xml`, newest first (the
/// document lists them oldest first). A malformed document yields none.
pub fn parse_metadata_versions(text: &str) -> Vec<String> {
    let Some((_, after)) = text.split_once("<versions>") else { return Vec::new() };
    let Some((inner, _)) = after.split_once("</versions>") else { return Vec::new() };
    let mut out = Vec::new();
    let mut rest = inner;
    while let Some((_, after)) = rest.split_once("<version>") {
        let Some((value, tail)) = after.split_once("</version>") else { break };
        let value = value.trim();
        if !value.is_empty() && value.len() <= 100 && out.last().is_none_or(|last| last != value) {
            out.push(value.to_owned());
        }
        rest = tail;
    }
    out.reverse();
    out
}

/// Maven-ish version order, best-effort: numeric runs compare numerically, letter
/// runs by their qualifier rank (alpha < beta < m < rc < snapshot < release <
/// sp, unknown ones with releases lexically); missing parts rank as zero.
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    fn tokens(v: &str) -> Vec<String> {
        let mut out = Vec::new();
        for part in v.split(|c: char| !c.is_ascii_alphanumeric()).filter(|part| !part.is_empty()) {
            let mut start = 0;
            let mut previous_digit: Option<bool> = None;
            for (index, ch) in part.char_indices() {
                let digit = ch.is_ascii_digit();
                if previous_digit.is_some_and(|previous| previous != digit) {
                    if index > start {
                        out.push(part[start..index].to_ascii_lowercase());
                    }
                    start = index;
                }
                previous_digit = Some(digit);
            }
            if start < part.len() {
                out.push(part[start..].to_ascii_lowercase());
            }
        }
        out
    }
    fn rank(t: &str) -> Option<u8> {
        match t {
            "a" | "alpha" => Some(0),
            "b" | "beta" => Some(1),
            "m" | "milestone" => Some(2),
            "rc" | "cr" => Some(3),
            "snapshot" => Some(4),
            "" | "ga" | "final" => Some(5),
            "sp" => Some(6),
            _ => None,
        }
    }
    let (a, b) = (tokens(a), tokens(b));
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).map(String::as_str);
        let y = b.get(i).map(String::as_str);
        let xn = x.and_then(|s| s.parse::<u64>().ok());
        let yn = y.and_then(|s| s.parse::<u64>().ok());
        let order = match (x, y, xn, yn) {
            (None, None, _, _) => Ordering::Equal,
            (Some(_), Some(_), Some(xn), Some(yn)) => xn.cmp(&yn),
            (Some(_), Some(_), Some(_), None) => Ordering::Greater,
            (Some(_), Some(_), None, Some(_)) => Ordering::Less,
            (Some(xs), Some(ys), None, None) => {
                let xr = rank(xs).unwrap_or(5);
                let yr = rank(ys).unwrap_or(5);
                if xr != yr { xr.cmp(&yr) } else { xs.cmp(ys) }
            }
            (Some(_), None, Some(xn), _) => xn.cmp(&0),
            (None, Some(_), _, Some(yn)) => 0u64.cmp(&yn),
            (Some(xs), None, None, _) => rank(xs).unwrap_or(5).cmp(&5),
            (None, Some(ys), _, None) => 5.cmp(&rank(ys).unwrap_or(5)),
        };
        if order != Ordering::Equal {
            return order;
        }
    }
    Ordering::Equal
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_urls_encode_the_query() {
        assert_eq!(
            groups_url("org.apache.ma").as_deref(),
            Some("https://search.maven.org/solrsearch/select?q=g:org.apache.ma*&rows=40&wt=json")
        );
        assert_eq!(
            artifacts_url("org.apache.maven", "maven-c").as_deref(),
            Some(
                "https://search.maven.org/solrsearch/select?q=g:%22org.apache.maven%22%20AND%20a:maven-c*&rows=30&wt=json"
            )
        );
        // An empty prefix asks the group's artifacts without a wildcard.
        assert_eq!(
            artifacts_url("org.example", "").as_deref(),
            Some("https://search.maven.org/solrsearch/select?q=g:%22org.example%22&rows=30&wt=json")
        );
        // A quote, a space or a traversal in the coordinates drops the query.
        assert_eq!(groups_url("org.apache\"ma"), None);
        assert_eq!(groups_url(""), None);
        assert_eq!(artifacts_url("org/../etc", "a"), None);
        assert_eq!(artifacts_url("org.example", "a b"), None);
        assert_eq!(metadata_url("org.example", "lib/../.."), None);
    }

    #[test]
    fn metadata_url_paths_the_group() {
        assert_eq!(
            metadata_url("org.apache.maven", "maven-core").as_deref(),
            Some("https://repo1.maven.org/maven2/org/apache/maven/maven-core/maven-metadata.xml")
        );
        assert_eq!(
            metadata_url("org.eclipse.platform", "org.eclipse.core.runtime").as_deref(),
            Some("https://repo1.maven.org/maven2/org/eclipse/platform/org.eclipse.core.runtime/maven-metadata.xml")
        );
        assert_eq!(metadata_url("org.example", ".."), None);
    }

    #[test]
    fn search_response_parses_distinct_coordinates() {
        let doc = r#"{"response":{"numFound":2,"docs":[
            {"g":"org.example","a":"lib","latestVersion":"2.0"},
            {"g":"org.example","a":"lib"},
            {"g":"org.example","a":"lib-other"}]}}"#;
        assert_eq!(parse_search_groups(doc).unwrap(), ["org.example"]);
        assert_eq!(parse_search_artifacts(doc).unwrap(), ["lib", "lib-other"]);
        assert_eq!(
            parse_search_artifacts_with_versions(doc).unwrap(),
            [("lib".to_owned(), Some("2.0".to_owned())), ("lib-other".to_owned(), None)]
        );
        assert_eq!(parse_search_groups("not json"), None);
    }

    #[test]
    fn artifact_prefix_search_ranks_exact_and_popular_coordinates_first() {
        assert_eq!(
            artifacts_by_prefix_url("lombok").as_deref(),
            Some("https://search.maven.org/solrsearch/select?q=a:lombok*&rows=40&wt=json")
        );
        assert_eq!(artifacts_by_prefix_url(""), None);
        assert_eq!(artifacts_by_prefix_url("lom bok"), None);

        let doc = r#"{"response":{"numFound":4,"docs":[
            {"g":"io.freefair.gradle","a":"lombok-plugin","latestVersion":"8.14","versionCount":33},
            {"g":"org.openrewrite.tools","a":"lombok","latestVersion":"1.18.37","versionCount":1},
            {"g":"org.projectlombok","a":"lombok","latestVersion":"1.18.38","versionCount":55},
            {"g":"org.projectlombok","a":"lombok","latestVersion":"1.18.38","versionCount":55}]}}"#;
        let entries = parse_search_artifact_entries(doc, "lombok").unwrap();
        assert_eq!(
            entries,
            vec![
                SearchArtifact {
                    group_id: "org.projectlombok".into(),
                    artifact_id: "lombok".into(),
                    version: Some("1.18.38".into()),
                },
                SearchArtifact {
                    group_id: "org.openrewrite.tools".into(),
                    artifact_id: "lombok".into(),
                    version: Some("1.18.37".into()),
                },
                SearchArtifact {
                    group_id: "io.freefair.gradle".into(),
                    artifact_id: "lombok-plugin".into(),
                    version: Some("8.14".into()),
                },
            ]
        );
        let encoded = encode_artifact_entry(&entries[0]);
        assert_eq!(decode_artifact_entry(&encoded), Some(entries[0].clone()));
        assert_eq!(decode_artifact_version(&encode_artifact_version("lib", Some("2.0"))), ("lib", Some("2.0")));
        assert_eq!(decode_artifact_version("legacy-plain"), ("legacy-plain", None));
    }

    #[test]
    fn repository_urls_and_version_order() {
        assert_eq!(
            repository_metadata_url(GOOGLE_MAVEN, "androidx.core", "core").as_deref(),
            Some("https://dl.google.com/dl/android/maven2/androidx/core/core/maven-metadata.xml")
        );
        assert_eq!(
            repository_metadata_url("https://plugins.gradle.org/m2/", "org.example", "plugin").as_deref(),
            Some("https://plugins.gradle.org/m2/org/example/plugin/maven-metadata.xml")
        );
        assert_eq!(compare_versions("1.10.0", "1.9.0"), Ordering::Greater);
        assert_eq!(compare_versions("2.0.0-beta-1", "2.0.0"), Ordering::Less);
        assert_eq!(compare_versions("1.0", "1.0.0"), Ordering::Equal);
    }

    #[test]
    fn google_maven_index_urls_and_tags() {
        assert_eq!(
            google_artifacts_url("androidx.activity").as_deref(),
            Some("https://dl.google.com/dl/android/maven2/androidx/activity/group-index.xml")
        );
        assert_eq!(google_artifacts_url("androidx..activity"), None);
        let groups = parse_google_groups(
            "<?xml version='1.0'?><metadata><androidx.activity/><com.android.tools.build/></metadata>",
        );
        assert_eq!(groups, ["androidx.activity", "com.android.tools.build"]);
        let artifacts = parse_google_artifacts(
            r#"<androidx.activity><activity versions="1.0,2.0"/><activity-compose versions="1.0"/></androidx.activity>"#,
        );
        assert_eq!(artifacts, ["activity", "activity-compose"]);
    }

    #[test]
    fn attached_qualifier_digits_compare_numerically() {
        assert_eq!(compare_versions("2.0.0-alpha01", "2.0.0"), Ordering::Less);
        assert_eq!(compare_versions("2.0.0-beta10", "2.0.0-beta2"), Ordering::Greater);
        assert_eq!(compare_versions("2.0.0-rc1", "2.0.0"), Ordering::Less);
        assert_eq!(compare_versions("2.0.0-alpha2", "2.0.0-alpha10"), Ordering::Less);
        assert_eq!(compare_versions("1.0.0-M1", "1.0.0"), Ordering::Less);
    }

    #[test]
    fn metadata_versions_read_newest_first() {
        let metadata = r#"<?xml version="1.0"?>
<metadata>
  <groupId>org.example</groupId>
  <artifactId>lib</artifactId>
  <versioning>
    <latest>2.0</latest>
    <versions>
      <version>1.0</version>
      <version>1.9.1</version>
      <version>2.0-beta-1</version>
      <version>2.0</version>
    </versions>
  </versioning>
</metadata>"#;
        assert_eq!(parse_metadata_versions(metadata), ["2.0", "2.0-beta-1", "1.9.1", "1.0"]);
        assert!(parse_metadata_versions("<metadata><groupId>x</groupId></metadata>").is_empty());
        assert!(parse_metadata_versions("").is_empty());
    }
}
