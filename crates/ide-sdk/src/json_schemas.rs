//! Settings › JSON Schema Mappings, sent as vscode-json-language-server's `json.schemas` and
//! yaml-language-server's `yaml.schemas`.
//!
//! Both servers prefix every pattern with `**/`, so a pattern is anchored to the project by making
//! it absolute. Both validate a file against every schema whose patterns match it, so the built-in
//! SchemaStore mappings exclude (`!pattern`) the files a custom mapping takes.

use ide_core::settings::JsonSchemaMapping;
use ide_language::LanguageServerConfig;
use serde_json::{Value, json};
use std::path::Path;

pub const JSON_SERVER: &str = "vscode-json-language-server";
pub const YAML_SERVER: &str = "yaml-language-server";

struct Mapping {
    url: String,
    /// Anchored patterns; exclusions (the user's `!pattern`, the schema file itself) come last.
    patterns: Vec<String>,
}

pub fn configure(cfg: &mut LanguageServerConfig, root: &Path, mappings: &[JsonSchemaMapping]) {
    if cfg.name != JSON_SERVER && cfg.name != YAML_SERVER {
        return;
    }
    let base = root_glob(root);
    let anchor = |pattern: &str| {
        let pattern = pattern.trim_start_matches("./").trim_start_matches('/');
        match &base {
            Some(base) => format!("{base}/{pattern}"),
            None => pattern.to_owned(),
        }
    };
    let mut taken: Vec<String> = Vec::new();
    let mappings: Vec<Mapping> = mappings
        .iter()
        .filter_map(|m| {
            let schema = m.schema.trim();
            let mut include = Vec::new();
            let mut exclude = Vec::new();
            for file in &m.files {
                let file = file.trim().replace('\\', "/");
                match file.strip_prefix('!') {
                    Some(negated) if !negated.trim().is_empty() => exclude.push(anchor(negated.trim())),
                    Some(_) => {}
                    None if !file.is_empty() => include.push(anchor(&file)),
                    None => {}
                }
            }
            if schema.is_empty() || include.is_empty() {
                return None;
            }
            // A schema in the project is not validated against itself.
            if !schema.contains("://")
                && let Ok(own) = root.join(schema).strip_prefix(root)
            {
                exclude.push(anchor(&own.to_string_lossy().replace('\\', "/")));
            }
            taken.extend(include.iter().cloned());
            let patterns = include.into_iter().chain(exclude.into_iter().map(|p| format!("!{p}"))).collect();
            Some(Mapping { url: schema_uri(root, schema), patterns })
        })
        .collect();
    if mappings.is_empty() {
        return;
    }
    let excluded: Vec<Value> = taken.iter().map(|p| json!(format!("!{p}"))).collect();
    let mut settings = cfg.settings.take().filter(Value::is_object).unwrap_or_else(|| json!({}));
    if cfg.name == JSON_SERVER {
        let schemas = &mut settings["json"]["schemas"];
        let builtin = match schemas.take() {
            Value::Array(list) => list,
            _ => Vec::new(),
        };
        let mut list: Vec<Value> =
            mappings.into_iter().map(|m| json!({ "url": m.url, "fileMatch": m.patterns })).collect();
        list.extend(builtin.into_iter().map(|mut entry| {
            if let Some(patterns) = entry.get_mut("fileMatch").and_then(Value::as_array_mut) {
                patterns.extend(excluded.iter().cloned());
            }
            entry
        }));
        *schemas = Value::Array(list);
    } else {
        let schemas = &mut settings["yaml"]["schemas"];
        if !schemas.is_object() {
            *schemas = json!({});
        }
        let map = schemas.as_object_mut().expect("object");
        for patterns in map.values_mut() {
            if let Value::String(single) = patterns {
                *patterns = json!([single.clone()]);
            }
            if let Some(list) = patterns.as_array_mut() {
                list.extend(excluded.iter().cloned());
            }
        }
        for m in mappings {
            let entry = map.entry(m.url).or_insert_with(|| json!([]));
            match entry.as_array_mut() {
                // A built-in schema mapped again: it no longer excludes the files mapped to it.
                Some(list) => {
                    list.retain(|p| {
                        !p.as_str().is_some_and(|p| m.patterns.iter().any(|f| p.strip_prefix('!') == Some(f.as_str())))
                    });
                    list.extend(m.patterns.into_iter().map(Value::String));
                }
                None => *entry = json!(m.patterns),
            }
        }
    }
    cfg.settings = Some(settings);
}

/// The project folder as the servers see it in a file URI's path (`/work/app`, `c:/work/app`), or
/// `None` when it holds glob characters, which neither server can escape: patterns then stay relative.
fn root_glob(root: &Path) -> Option<String> {
    let mut path = root.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_owned();
    if path.contains(['*', '?', '[', ']', '{', '}']) {
        return None;
    }
    // vscode-uri lower-cases the drive letter of the file URIs both servers match against.
    if path.as_bytes().get(1) == Some(&b':') {
        path[..1].make_ascii_lowercase();
    }
    Some(path)
}

/// A URL as it is; a path, relative to the project, as a `file:` URI.
fn schema_uri(root: &Path, schema: &str) -> String {
    if schema.contains("://") {
        return schema.to_owned();
    }
    let path = root.join(schema);
    url::Url::from_file_path(&path).map_or_else(|()| path.to_string_lossy().into_owned(), String::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_language::LanguageRegistry;

    fn server(language: &str, name: &str) -> LanguageServerConfig {
        let registry = LanguageRegistry::load(None).unwrap();
        let lang = registry.get(&ide_core::LanguageId::new(language)).expect("language");
        lang.language_servers.iter().find(|s| s.name == name).expect("server").clone()
    }

    fn mapping(schema: &str, files: &[&str]) -> JsonSchemaMapping {
        JsonSchemaMapping {
            name: "Custom".into(),
            schema: schema.into(),
            files: files.iter().map(|f| (*f).to_owned()).collect(),
        }
    }

    /// An absolute folder on every platform, and the pattern prefix the servers match it with.
    fn root() -> (std::path::PathBuf, String) {
        let root = std::env::temp_dir().join("app");
        let base = root_glob(&root).expect("no glob characters");
        (root, base)
    }

    #[test]
    fn custom_json_mappings_come_first_and_built_in_ones_skip_their_files() {
        let mut cfg = server("json", JSON_SERVER);
        let (root, base) = root();
        configure(
            &mut cfg,
            &root,
            &[mapping("schemas/app.json", &["./config/*.json", " package.json ", "!config/x.json"])],
        );
        let schemas = cfg.settings.as_ref().unwrap()["json"]["schemas"].as_array().unwrap().clone();
        let url = String::from(url::Url::from_file_path(root.join("schemas/app.json")).unwrap());
        assert_eq!(
            schemas[0],
            json!({ "url": url, "fileMatch": [
                format!("{base}/config/*.json"),
                format!("{base}/package.json"),
                format!("!{base}/config/x.json"),
                format!("!{base}/schemas/app.json"),
            ] })
        );
        let package = schemas.iter().find(|s| s["url"] == "https://json.schemastore.org/package.json").unwrap();
        assert_eq!(
            package["fileMatch"],
            json!(["package.json", format!("!{base}/config/*.json"), format!("!{base}/package.json")])
        );
        assert_eq!(cfg.settings.as_ref().unwrap()["json"]["validate"]["enable"], json!(true));
    }

    #[test]
    fn custom_yaml_mappings_add_to_yaml_schemas() {
        let mut cfg = server("yaml", YAML_SERVER);
        let (root, base) = root();
        configure(&mut cfg, &root, &[mapping("https://example.com/s.json", &["deploy\\*.yaml"])]);
        let schemas = cfg.settings.as_ref().unwrap()["yaml"]["schemas"].as_object().unwrap().clone();
        assert_eq!(schemas["https://example.com/s.json"], json!([format!("{base}/deploy/*.yaml")]));
        let compose = schemas.get(ide_language::COMPOSE_SCHEMA_URL).unwrap().as_array().unwrap();
        assert_eq!(compose.last(), Some(&json!(format!("!{base}/deploy/*.yaml"))));
        assert!(compose.contains(&json!("compose.yaml")));
    }

    #[test]
    fn project_folders_become_pattern_prefixes() {
        assert_eq!(root_glob(Path::new("/work/my app/")).as_deref(), Some("/work/my app"));
        assert_eq!(root_glob(Path::new("C:\\work\\app")).as_deref(), Some("c:/work/app"));
        assert_eq!(root_glob(Path::new("/work/[draft]")), None);
    }

    #[test]
    fn incomplete_mappings_and_other_servers_are_left_alone() {
        let mut cfg = server("json", JSON_SERVER);
        let before = cfg.settings.clone();
        let (root, _) = root();
        configure(&mut cfg, &root, &[mapping("", &["a.json"]), mapping("s.json", &["  ", "!a.json"])]);
        assert_eq!(cfg.settings, before);
        let mut other = LanguageServerConfig { name: "taplo".into(), ..cfg.clone() };
        configure(&mut other, &root, &[mapping("s.json", &["a.toml"])]);
        assert_eq!(other.settings, before);
    }
}
