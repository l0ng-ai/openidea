use super::{DependencyUpdate, ManifestDependency};
use ide_core::{Pos, Range};
use semver::{Op, Version, VersionReq};
use serde::{Deserialize, Serialize};
use specta::Type;
use toml_edit::{Document, Item, TableLike};

/// Hosts that serve only public mirrors of crates.io. A project that builds from one of these has
/// nothing private to leak.
const PUBLIC_MIRRORS: &[&str] = &[
    "rsproxy.cn",
    "mirrors.ustc.edu.cn",
    "mirrors.tuna.tsinghua.edu.cn",
    "mirrors.sjtug.sjtu.edu.cn",
    "mirror.sjtu.edu.cn",
    "mirrors.bfsu.edu.cn",
    "mirrors.aliyun.com",
];

/// Whether an index is crates.io's own or one of its public mirrors.
pub fn public_registry_index(index: &str) -> bool {
    if matches!(index, "https://github.com/rust-lang/crates.io-index" | "sparse+https://index.crates.io/") {
        return true;
    }
    let url = index.strip_prefix("sparse+").unwrap_or(index);
    let Some((_, rest)) = url.split_once("://") else { return false };
    PUBLIC_MIRRORS.contains(&rest.split('/').next().unwrap_or_default())
}

/// Never resolve a replaced crates.io source or an unknown index by asking the
/// public sparse index directly. Explicit alternate dependency registries are
/// already excluded by dependencies().
pub fn allows_public_registry(text: &str) -> bool {
    let Ok(doc) = text.parse::<Document<String>>() else { return false };
    // Cargo config includes can add sources whose routing we have not inspected.
    if doc.get("include").is_some() {
        return false;
    }
    let public = |index: &Item| index.as_str().is_some_and(public_registry_index);
    if let Some(sources) = doc.get("source") {
        let Some(sources) = sources.as_table_like() else { return false };
        if let Some(source) = sources.get("crates-io") {
            let Some(source) = source.as_table_like() else { return false };
            // A replacement declared next to it, in the same file, is known; any other isn't.
            let replacement = |name: &Item| {
                name.as_str()
                    .and_then(|name| sources.get(name)?.as_table_like())
                    .is_some_and(|source| source.len() == 1 && source.get("registry").is_some_and(public))
            };
            if source.iter().any(|(key, value)| match key {
                "registry" => !public(value),
                "replace-with" => !replacement(value),
                _ => true,
            }) {
                return false;
            }
        }
    }
    if let Some(registries) = doc.get("registries") {
        let Some(registries) = registries.as_table_like() else { return false };
        if let Some(registry) = registries.get("crates-io") {
            let Some(registry) = registry.as_table_like() else { return false };
            if registry.get("index").is_some_and(|index| !public(index)) {
                return false;
            }
        }
    }
    true
}

/// Cargo's sparse-index path, including the special cases for short names.
pub fn index_path(name: &str) -> Option<String> {
    if name.is_empty()
        || name.len() > 64
        || !name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        || !name.as_bytes()[0].is_ascii_alphabetic()
    {
        return None;
    }
    let name = name.to_ascii_lowercase();
    Some(match name.len() {
        1 => format!("1/{name}"),
        2 => format!("2/{name}"),
        3 => format!("3/{}/{name}", &name[..1]),
        _ => format!("{}/{}/{name}", &name[..2], &name[2..4]),
    })
}

pub fn parse_index(text: &str) -> Option<Vec<String>> {
    #[derive(Deserialize)]
    struct Entry {
        vers: String,
        #[serde(default)]
        yanked: bool,
    }
    let mut versions = Vec::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let entry: Entry = serde_json::from_str(line).ok()?;
        if !entry.yanked {
            versions.push(Version::parse(&entry.vers).ok()?);
        }
    }
    versions.sort_unstable_by(|a, b| b.cmp(a));
    versions.dedup();
    Some(versions.into_iter().map(|v| v.to_string()).collect())
}

/// A complete TOML parser supplies spans, so strings/comments that resemble tables
/// never become dependencies. Broken documents are silent until they parse again.
pub fn dependencies(text: &str) -> Vec<ManifestDependency> {
    let Ok(doc) = text.parse::<Document<String>>() else { return Vec::new() };
    let mut out = Vec::new();
    sections(doc.as_table(), text, &mut out);
    if let Some(workspace) = doc.get("workspace").and_then(Item::as_table_like)
        && let Some(deps) = workspace.get("dependencies").and_then(Item::as_table_like)
    {
        collect(deps, text, &mut out);
    }
    if let Some(targets) = doc.get("target").and_then(Item::as_table_like) {
        for (_, target) in targets.iter() {
            if let Some(target) = target.as_table_like() {
                sections(target, text, &mut out);
            }
        }
    }
    out.sort_unstable_by_key(|d| d.from);
    out
}

fn sections(table: &dyn TableLike, text: &str, out: &mut Vec<ManifestDependency>) {
    for section in ["dependencies", "dev-dependencies", "build-dependencies"] {
        if let Some(deps) = table.get(section).and_then(Item::as_table_like) {
            collect(deps, text, out);
        }
    }
}

fn collect(table: &dyn TableLike, text: &str, out: &mut Vec<ManifestDependency>) {
    for (name, item) in table.iter() {
        let (package, value) = if let Some(dep) = item.as_table_like() {
            if ["path", "git", "registry", "registry-index"].iter().any(|k| dep.contains_key(k))
                || dep.get("workspace").and_then(Item::as_bool) == Some(true)
            {
                continue;
            }
            let Some(version) = dep.get("version") else { continue };
            (dep.get("package").and_then(Item::as_str).unwrap_or(name), version)
        } else {
            (name, item)
        };
        if index_path(package).is_none() {
            continue;
        }
        let Some(requirement) = value.as_str() else { continue };
        let Some(span) = value.span() else { continue };
        let Some(raw) = text.get(span.clone()) else { continue };
        // Spans cover the encoded TOML string. Replace its entire contents,
        // including escapes, while retaining the original quote delimiters.
        let delimiter = if raw.starts_with("\"\"\"") || raw.starts_with("'''") { 3 } else { 1 };
        out.push(ManifestDependency {
            package: package.to_owned(),
            requirement: requirement.to_owned(),
            from: text[..span.start + delimiter].encode_utf16().count() as u32,
            to: text[..span.end - delimiter].encode_utf16().count() as u32,
        });
    }
}

/// Where a dependency of a manifest comes from.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct DependencySource {
    pub package: String,
    /// Its folder, relative to the manifest that declares it.
    pub path: Option<String>,
    pub requirement: Option<String>,
    /// `workspace = true`: declared under this name in the workspace's root manifest.
    pub inherited: bool,
}

/// A string in the `features = […]` of a dependency.
#[derive(Clone, Debug, PartialEq)]
pub struct FeatureReference {
    /// The dependency's key in the manifest.
    pub key: String,
    pub source: DependencySource,
    /// UTF-16 offsets of the string's contents (quotes excluded).
    pub from: u32,
    pub to: u32,
    /// The other features the array lists.
    pub listed: Vec<String>,
}

/// The feature string of a dependency at UTF-16 `offset`, its ends included.
pub fn feature_at(text: &str, offset: u32) -> Option<FeatureReference> {
    let doc = text.parse::<Document<String>>().ok()?;
    dependency_tables(doc.as_table()).into_iter().flat_map(|table| table.iter()).find_map(|(key, item)| {
        let array = item.as_table_like()?.get("features")?.as_array()?;
        array.iter().enumerate().find_map(|(index, value)| {
            let (from, to) = string_contents(text, value.as_str().and(value.span())?)?;
            (from..=to).contains(&offset).then(|| FeatureReference {
                key: key.to_owned(),
                source: dependency_source(key, item),
                from,
                to,
                listed: array
                    .iter()
                    .enumerate()
                    .filter_map(|(at, other)| other.as_str().filter(|_| at != index).map(str::to_owned))
                    .collect(),
            })
        })
    })
}

/// The `[workspace.dependencies]` entry `key` of a root manifest; `None` without the table or entry.
pub fn workspace_dependency(text: &str, key: &str) -> Option<DependencySource> {
    let doc = text.parse::<Document<String>>().ok()?;
    let entry = doc.get("workspace")?.as_table_like()?.get("dependencies")?.as_table_like()?.get(key)?;
    Some(dependency_source(key, entry))
}

fn dependency_source(key: &str, item: &Item) -> DependencySource {
    let Some(table) = item.as_table_like() else {
        return DependencySource {
            package: key.to_owned(),
            requirement: item.as_str().map(str::to_owned),
            ..Default::default()
        };
    };
    let text = |name: &str| table.get(name).and_then(Item::as_str).map(str::to_owned);
    DependencySource {
        package: text("package").unwrap_or_else(|| key.to_owned()),
        path: text("path"),
        requirement: text("version"),
        inherited: table.get("workspace").and_then(Item::as_bool) == Some(true),
    }
}

/// The dependency tables of a manifest: its own, per target and the workspace's.
fn dependency_tables(doc: &toml_edit::Table) -> Vec<&dyn TableLike> {
    let mut owners: Vec<&dyn TableLike> = vec![doc];
    if let Some(targets) = doc.get("target").and_then(Item::as_table_like) {
        owners.extend(targets.iter().filter_map(|(_, target)| target.as_table_like()));
    }
    let own = owners.into_iter().flat_map(|owner| {
        ["dependencies", "dev-dependencies", "build-dependencies"]
            .into_iter()
            .filter_map(move |section| owner.get(section).and_then(Item::as_table_like))
    });
    let workspace = doc.get("workspace").and_then(Item::as_table_like);
    own.chain(workspace.and_then(|w| w.get("dependencies")).and_then(Item::as_table_like)).collect()
}

/// UTF-16 offsets of the contents of the TOML string at `span`.
fn string_contents(text: &str, span: std::ops::Range<usize>) -> Option<(u32, u32)> {
    let raw = text.get(span.clone())?;
    let delimiter = if raw.starts_with("\"\"\"") || raw.starts_with("'''") { 3 } else { 1 };
    let utf16 = |at: usize| Some(text.get(..at)?.encode_utf16().count() as u32);
    Some((utf16(span.start + delimiter)?, utf16(span.end - delimiter)?))
}

/// A feature a package offers its dependents.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CargoPackageFeature {
    pub name: String,
    /// The features and dependencies it turns on.
    pub enables: Vec<String>,
    /// Its key in the package's manifest; the dependency's, for an optional dependency's feature.
    pub range: Range,
}

/// The features of a package's manifest, those of its optional dependencies last. An optional
/// dependency that a feature names as `dep:…` has no feature of its own.
pub fn features(text: &str) -> Vec<CargoPackageFeature> {
    let Ok(doc) = text.parse::<Document<String>>() else { return Vec::new() };
    let range = |table: &dyn TableLike, name: &str| {
        let span = table.get_key_value(name)?.0.span()?;
        Some(Range { start: position(text, span.start)?, end: position(text, span.end)? })
    };
    let mut out: Vec<CargoPackageFeature> = Vec::new();
    if let Some(table) = doc.get("features").and_then(Item::as_table_like) {
        for (name, item) in table.iter() {
            let Some(range) = range(table, name) else { continue };
            let enables = item.as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_owned)).collect();
            out.push(CargoPackageFeature { name: name.to_owned(), enables, range });
        }
    }
    let hidden: Vec<String> =
        out.iter().flat_map(|f| &f.enables).filter_map(|e| e.strip_prefix("dep:").map(str::to_owned)).collect();
    for table in dependency_tables(doc.as_table()) {
        for (name, item) in table.iter() {
            let optional = item.as_table_like().and_then(|t| t.get("optional")).and_then(Item::as_bool) == Some(true);
            if !optional || hidden.iter().any(|h| h == name) || out.iter().any(|f| f.name == name) {
                continue;
            }
            let Some(range) = range(table, name) else { continue };
            out.push(CargoPackageFeature { name: name.to_owned(), enables: vec![format!("dep:{name}")], range });
        }
    }
    out
}

fn position(text: &str, at: usize) -> Option<Pos> {
    let before = text.get(..at)?;
    let line_start = before.rfind('\n').map_or(0, |newline| newline + 1);
    Some(Pos::new(before.matches('\n').count() as u32, before[line_start..].encode_utf16().count() as u32))
}

pub fn update(requirement: &str, versions: &[String]) -> Option<DependencyUpdate> {
    let req = VersionReq::parse(requirement).ok()?;
    let prerelease = req.comparators.iter().any(|c| !c.pre.is_empty());
    let latest =
        versions.iter().filter_map(|v| Version::parse(v).ok()).filter(|v| prerelease || v.pre.is_empty()).max()?;
    if req.matches(&latest) {
        return None;
    }
    // An unavailable future version isn't an invitation to downgrade.
    if req.comparators.iter().any(|c| {
        (c.op == Op::Greater
            && c.patch.is_none()
            && (latest.major < c.major
                || (latest.major == c.major && c.minor.is_none_or(|minor| latest.minor <= minor))))
            || !matches!(c.op, Op::Less | Op::LessEq)
                && latest
                    <= Version {
                        major: c.major,
                        minor: c.minor.unwrap_or(0),
                        patch: c.patch.unwrap_or(0),
                        pre: c.pre.clone(),
                        build: Default::default(),
                    }
    }) {
        return None;
    }
    let trimmed = requirement.trim();
    let digits = trimmed.trim_start_matches(['^', '~', '=']).trim_start();
    let simple = digits.split('.').all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()));
    let mut replacement = latest.to_string();
    if simple && latest.pre.is_empty() {
        let precision = digits.split('.').count();
        let version = match precision {
            1 => latest.major.to_string(),
            2 => format!("{}.{}", latest.major, latest.minor),
            _ => latest.to_string(),
        };
        let candidate = format!("{}{version}", &trimmed[..trimmed.len() - digits.len()]);
        if VersionReq::parse(&candidate).is_ok_and(|r| r.matches(&latest)) {
            replacement = candidate;
        }
    }
    Some(DependencyUpdate { latest: latest.to_string(), replacement })
}

#[cfg(test)]
mod tests;
