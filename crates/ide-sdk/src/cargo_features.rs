//! The Cargo features rust-analyzer analyses a workspace with (`languages.rust.cargoFeatures`).

use crate::apply::rust_bin;
use crate::exe;
use crate::exec::{query_in, which};
use ide_core::settings::Settings;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

const QUERY_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
struct Metadata {
    packages: Vec<Package>,
    workspace_root: PathBuf,
}

#[derive(Deserialize)]
struct Package {
    name: String,
    manifest_path: PathBuf,
    edition: String,
    features: BTreeMap<String, Vec<String>>,
}

/// The last options of each folder, for when its manifests cannot be read.
static LAST: LazyLock<Mutex<HashMap<PathBuf, Option<Value>>>> = LazyLock::new(Default::default);

/// rust-analyzer's options for the server at `dir`; `None` leaves its defaults. While a manifest is
/// broken the options stay as they were, so an unrelated change doesn't restart the server without them.
pub(crate) fn analysis_options(root: &Path, dir: &Path, s: &Settings) -> Option<Value> {
    let chosen = &s.languages.rust.cargo_features;
    if chosen.is_empty() {
        return None;
    }
    let metadata = metadata(root, dir, s);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let Some(metadata) = metadata else {
        tracing::warn!("{}: cannot read the Cargo features", dir.display());
        return last.get(dir).cloned().flatten();
    };
    let options = options(&metadata, dir, chosen);
    last.insert(dir.to_path_buf(), options.clone());
    options
}

fn metadata(root: &Path, dir: &Path, s: &Settings) -> Option<Metadata> {
    let cargo = rust_bin(root, s)
        .map(|(bin, _)| bin.join(exe("cargo")))
        .filter(|cargo| cargo.is_file())
        .or_else(|| which("cargo"))?;
    let args = ["metadata", "--format-version", "1", "--no-deps", "--offline"];
    serde_json::from_str(&query_in(&cargo, &args, Some(dir), &[], QUERY_TIMEOUT)?).ok()
}

/// Cargo turns default features off for the whole workspace, so once one package goes without its own
/// every other package's `default` is named. That is done only then: to a member with an optional
/// dependency on `a`, `a/default` also turns that dependency on. A feature no longer in its manifest is
/// left out: cargo fails on it.
fn options(metadata: &Metadata, dir: &Path, chosen: &BTreeMap<String, Vec<String>>) -> Option<Value> {
    const DEFAULT: &str = "default";
    let packages = &metadata.packages;
    let chosen_in = |package: &Package| -> Vec<&str> {
        let own = chosen.get(&package.name).map(|own| own.iter().map(String::as_str).collect());
        own.unwrap_or_else(|| vec![DEFAULT])
    };
    let without_default = packages.iter().any(|p| p.features.contains_key(DEFAULT) && !chosen_in(p).contains(&DEFAULT));
    let unprefixed = unprefixed_package(metadata, dir);
    let mut features = Vec::new();
    for package in packages {
        for feature in chosen_in(package) {
            if package.features.contains_key(feature) && (without_default || feature != DEFAULT) {
                let plain = unprefixed.is_some_and(|p| std::ptr::eq(p, package));
                features.push(if plain { feature.to_owned() } else { format!("{}/{feature}", package.name) });
            }
        }
    }
    if !without_default && features.is_empty() {
        return None;
    }
    let mut options = json!({ "cargo": { "noDefaultFeatures": without_default, "features": features } });
    if packages.len() > 1 {
        // Saving a binary or a test checks its package alone, and rust-analyzer then drops every
        // `package/feature`: the check keeps cargo's defaults instead of running with no features.
        options["check"] = json!({ "noDefaultFeatures": false, "features": [] });
    }
    Some(options)
}

/// The package whose features are named without `package/`: the only one, or with cargo's first
/// resolver the one in `dir`, where a prefix names a dependency of that package.
fn unprefixed_package<'a>(metadata: &'a Metadata, dir: &Path) -> Option<&'a Package> {
    if let [package] = metadata.packages.as_slice() {
        return Some(package);
    }
    let same = |a: Option<&Path>, b: &Path| {
        a.and_then(|a| ide_core::canonicalize(a).ok()).is_some_and(|a| ide_core::canonicalize(b).is_ok_and(|b| a == b))
    };
    let in_folder = |folder: &Path| metadata.packages.iter().find(|p| same(p.manifest_path.parent(), folder));
    let current = in_folder(dir)?;
    let manifest = std::fs::read_to_string(metadata.workspace_root.join("Cargo.toml")).unwrap_or_default();
    let manifest: toml::Table = manifest.parse().unwrap_or_default();
    let resolver = ["workspace", "package"].iter().find_map(|table| manifest.get(*table)?.get("resolver")?.as_str());
    let first = match resolver {
        Some(resolver) => resolver == "1",
        None => in_folder(&metadata.workspace_root).is_none_or(|p| matches!(p.edition.as_str(), "2015" | "2018")),
    };
    first.then_some(current)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Writes packages (folder, name, `[features]` lines); the one in `""` adds `head` to its manifest.
    fn workspace(head: &str, packages: &[(&str, &str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("Cargo.toml"), head).unwrap();
        for (folder, name, features) in packages {
            let package = dir.path().join(folder);
            std::fs::create_dir_all(package.join("src")).unwrap();
            std::fs::write(package.join("src/lib.rs"), "").unwrap();
            let head = if folder.is_empty() { head } else { "" };
            let manifest = format!("[package]\nname = '{name}'\nversion = '0.1.0'\n[features]\n{features}\n{head}\n");
            std::fs::write(package.join("Cargo.toml"), manifest).unwrap();
        }
        dir
    }

    fn choose(chosen: &[(&str, &[&str])]) -> Settings {
        let mut s = Settings::default();
        s.languages.rust.cargo_features =
            chosen.iter().map(|(p, f)| ((*p).to_owned(), f.iter().map(|f| (*f).to_owned()).collect())).collect();
        s
    }

    /// The features cargo turns on in each package, asked the way rust-analyzer asks it.
    fn active(dir: &Path, s: &Settings) -> BTreeMap<String, Vec<String>> {
        let mut args = vec!["metadata".to_owned(), "--format-version=1".into(), "--offline".into()];
        if let Some(options) = analysis_options(dir, dir, s) {
            if options["cargo"]["noDefaultFeatures"] == true {
                args.push("--no-default-features".into());
            }
            let features: Vec<String> = serde_json::from_value(options["cargo"]["features"].clone()).unwrap();
            args.extend(["--features".into(), features.join(",")]);
        }
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let json =
            query_in(&which("cargo").unwrap(), &args, Some(dir), &[], QUERY_TIMEOUT).expect("cargo accepts the flags");
        let metadata: Value = serde_json::from_str(&json).unwrap();
        let name = |id: &Value| {
            let package = metadata["packages"].as_array().unwrap().iter().find(|p| p["id"] == *id).unwrap();
            package["name"].as_str().unwrap().to_owned()
        };
        let nodes = metadata["resolve"]["nodes"].as_array().unwrap();
        nodes.iter().map(|n| (name(&n["id"]), serde_json::from_value(n["features"].clone()).unwrap())).collect()
    }

    fn expect(features: &[(&str, &[&str])]) -> BTreeMap<String, Vec<String>> {
        features.iter().map(|(p, f)| ((*p).to_owned(), f.iter().map(|f| (*f).to_owned()).collect())).collect()
    }

    const A: &str = "default = ['std']\nstd = []\nextra = []";
    const B: &str = "default = ['x']\nx = []";

    #[test]
    fn a_choice_in_one_package_keeps_the_defaults_of_the_others() {
        for resolver in ["1", "2"] {
            let head = format!("[workspace]\nmembers = ['a', 'b', 'c']\nresolver = '{resolver}'\n");
            let dir = workspace(&head, &[("a", "a", A), ("b", "b", B), ("c", "c", "")]);
            let on = |chosen: &[(&str, &[&str])]| active(dir.path(), &choose(chosen));
            let defaults = expect(&[("a", &["default", "std"]), ("b", &["default", "x"]), ("c", &[])]);
            assert_eq!(on(&[]), defaults);
            assert_eq!(on(&[("a", &["extra"])]), expect(&[("a", &["extra"]), ("b", &["default", "x"]), ("c", &[])]));
            let added = expect(&[("a", &["default", "extra", "std"]), ("b", &["default", "x"]), ("c", &[])]);
            assert_eq!(on(&[("a", &["default", "extra"])]), added);
            assert_eq!(on(&[("a", &[])]), expect(&[("a", &[]), ("b", &["default", "x"]), ("c", &[])]));
            assert_eq!(on(&[("a", &["gone", "std"]), ("b", &[])]), expect(&[("a", &["std"]), ("b", &[]), ("c", &[])]));
        }
    }

    /// Cargo refuses `package/feature` for the package of the folder with the first resolver.
    #[test]
    fn a_package_at_the_workspace_root_follows_its_resolver() {
        for (edition, resolver) in [("2018", ""), ("2018", "2"), ("2021", ""), ("2021", "1")] {
            let resolver = if resolver.is_empty() { String::new() } else { format!("resolver = '{resolver}'") };
            let alone = workspace("", &[("", "app", A)]);
            let manifest = alone.path().join("Cargo.toml");
            let text = std::fs::read_to_string(&manifest).unwrap();
            let own = format!("version = '0.1.0'\nedition = '{edition}'\n{resolver}");
            std::fs::write(&manifest, text.replace("version = '0.1.0'", &own)).unwrap();
            let s = choose(&[("app", &["extra"])]);
            assert_eq!(active(alone.path(), &s), expect(&[("app", &["extra"])]), "{edition} {resolver}");

            let dir = workspace(&format!("[workspace]\nmembers = ['b']\n{resolver}"), &[("", "app", A), ("b", "b", B)]);
            let manifest = dir.path().join("Cargo.toml");
            let text = std::fs::read_to_string(&manifest).unwrap();
            let own = format!("version = '0.1.0'\nedition = '{edition}'");
            std::fs::write(&manifest, text.replacen("version = '0.1.0'", &own, 1)).unwrap();
            let both = expect(&[("app", &["extra"]), ("b", &["default", "x"])]);
            assert_eq!(active(dir.path(), &s), both, "{edition} {resolver}");
        }
    }

    #[test]
    fn a_member_folder_opened_on_its_own_loads() {
        for head in ["", "resolver = '1'", "resolver = '2'"] {
            let dir = workspace(
                &format!("[workspace]\nmembers = ['a', 'b']\n{head}\n"),
                &[("a", "a", A), ("b", "b", "default = ['x']\nx = []\ny = []")],
            );
            let on = active(&dir.path().join("b"), &choose(&[("b", &["y"])]));
            assert_eq!(on, expect(&[("a", &["default", "std"]), ("b", &["y"])]), "{head}");
        }
    }

    #[test]
    fn a_feature_added_to_the_defaults_leaves_optional_dependencies_off() {
        let dir = workspace(
            "[workspace]\nmembers = ['a', 'b', 'c']\nresolver = '2'\n",
            &[("a", "a", A), ("b", "b", "[dependencies]\na = { path = '../a', optional = true }"), ("c", "c", A)],
        );
        let on = active(dir.path(), &choose(&[("c", &["default", "extra"])]));
        assert_eq!(on["b"], Vec::<String>::new());
        assert_eq!(on["c"], ["default", "extra", "std"]);
    }

    /// Checking one package of several, rust-analyzer drops `package/feature`.
    #[test]
    fn the_external_linter_follows_only_a_lone_package() {
        let s = choose(&[("app", &["extra"])]);
        let alone = workspace("", &[("", "app", A)]);
        let cargo = json!({ "noDefaultFeatures": true, "features": ["extra"] });
        assert_eq!(analysis_options(alone.path(), alone.path(), &s), Some(json!({ "cargo": cargo })));
        let two = workspace("[workspace]\nmembers = ['b']\nresolver = '2'", &[("", "app", A), ("b", "b", B)]);
        let options = analysis_options(two.path(), two.path(), &s).unwrap();
        assert_eq!(options["check"], json!({ "noDefaultFeatures": false, "features": [] }));
    }

    #[test]
    fn a_broken_manifest_keeps_the_options_until_it_is_read_again() {
        let dir = workspace("", &[("", "app", A)]);
        let s = choose(&[("app", &["extra"])]);
        let get = || analysis_options(dir.path(), dir.path(), &s);
        let before = get();
        assert!(before.is_some());
        let manifest = dir.path().join("Cargo.toml");
        let text = std::fs::read_to_string(&manifest).unwrap();
        std::fs::write(&manifest, "[package\n").unwrap();
        assert_eq!(get(), before);
        std::fs::write(&manifest, text.replace("extra = []", "renamed = []")).unwrap();
        let cargo = json!({ "noDefaultFeatures": true, "features": [] });
        assert_eq!(get(), Some(json!({ "cargo": cargo })));
    }

    #[test]
    fn other_workspaces_and_unreadable_manifests_keep_the_defaults() {
        let dir = workspace("", &[("", "app", A)]);
        assert_eq!(analysis_options(dir.path(), dir.path(), &choose(&[("other", &["std"])])), None);
        std::fs::write(dir.path().join("Cargo.toml"), "[package\n").unwrap();
        assert_eq!(analysis_options(dir.path(), dir.path(), &choose(&[("app", &["std"])])), None);
    }
}
