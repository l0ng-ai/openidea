//! Bundled XML catalogs for LemMinX so known-broken remote XSDs resolve locally.
//!
//! Doctrine's hosted `doctrine-mapping.xsd` advertises the wrong `targetNamespace`
//! (the schema URL itself) after an http→https rewrite, so any mapping file that
//! points `xsi:schemaLocation` at that URL fails with `TargetNamespace.1` /
//! `cvc-elt.1.a`. An OASIS catalog maps the namespace and those system IDs to the
//! correct upstream schema we ship.
//!
//! liquibase.org answers downloads of its schemas with 403, so every changelog failed with
//! `DownloadProblem` and `cvc-elt.1.a`. Its namespace maps to the schema of Liquibase 4.33
//! (Apache-2.0) for all versions: each one extends those before it, and Liquibase itself
//! validates with the copies in its jar.

use ide_language::LanguageServerConfig;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub const SERVER: &str = "lemminx";

const DOCTRINE_XSD: &str = include_str!("../schemas/xml/doctrine-mapping.xsd");

/// The schemas the catalog names, written next to it.
const SCHEMAS: [(&str, &str); 3] = [
    ("doctrine-mapping.xsd", DOCTRINE_XSD),
    ("liquibase-dbchangelog.xsd", include_str!("../schemas/xml/liquibase-dbchangelog.xsd")),
    ("liquibase-dbchangelog-ext.xsd", include_str!("../schemas/xml/liquibase-dbchangelog-ext.xsd")),
];

const CATALOG_TEMPLATE: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<catalog xmlns="urn:oasis:names:tc:entity:xmlns:xml:catalog">
  <uri name="http://doctrine-project.org/schemas/orm/doctrine-mapping" uri="doctrine-mapping.xsd"/>
  <uri name="https://www.doctrine-project.org/schemas/orm/doctrine-mapping.xsd" uri="doctrine-mapping.xsd"/>
  <system systemId="https://www.doctrine-project.org/schemas/orm/doctrine-mapping.xsd" uri="doctrine-mapping.xsd"/>
  <system systemId="http://www.doctrine-project.org/schemas/orm/doctrine-mapping.xsd" uri="doctrine-mapping.xsd"/>
  <uri name="http://www.liquibase.org/xml/ns/dbchangelog" uri="liquibase-dbchangelog.xsd"/>
  <uri name="http://www.liquibase.org/xml/ns/dbchangelog-ext" uri="liquibase-dbchangelog-ext.xsd"/>
</catalog>
"#;

/// Keep explicit catalogs ahead of bundled and project defaults.
pub(super) fn configure_lemminx_catalogs(cfg: &mut LanguageServerConfig, project_root: &Path) {
    if cfg.name != SERVER {
        return;
    }
    let Some(catalog) = ensure_catalog() else { return };
    let spring = spring_catalog(project_root, &catalog);
    let mut settings = cfg.settings.take().filter(Value::is_object).unwrap_or_else(|| json!({}));
    let Some(root) = settings.as_object_mut() else {
        cfg.settings = Some(settings);
        return;
    };
    let Some(xml) = root.entry("xml").or_insert_with(|| json!({})).as_object_mut() else {
        cfg.settings = Some(settings);
        return;
    };
    let Some(catalogs) = xml.entry("catalogs").or_insert_with(|| json!([])).as_array_mut() else {
        cfg.settings = Some(settings);
        return;
    };
    for path in [Some(catalog), spring].into_iter().flatten() {
        let value = Value::String(path_for_settings(&path));
        if !catalogs.contains(&value) {
            catalogs.push(value);
        }
    }
    cfg.settings = Some(settings);
}

pub(super) fn is_spring_schemas(path: &Path) -> bool {
    path.ends_with("META-INF/spring.schemas")
}

/// Whether adding or removing `path` changes the project's catalog. An XSD's own text doesn't.
pub(super) fn affects_catalog(path: &Path) -> bool {
    is_spring_schemas(path) || path.extension().is_some_and(|ext| ext == "xsd")
}

fn spring_catalog(project_root: &Path, bundled: &Path) -> Option<PathBuf> {
    use std::fmt::Write;
    use std::hash::{DefaultHasher, Hash, Hasher};

    let root = dunce::canonicalize(project_root).ok()?;
    let mut mappings = std::collections::BTreeMap::new();
    let files = ignore::WalkBuilder::new(&root)
        .parents(false)
        .filter_entry(|entry| {
            entry.depth() == 0
                || !matches!(entry.file_name().to_str(), Some("target" | "build" | "out" | "node_modules"))
        })
        .sort_by_file_name(Ord::cmp)
        .build();
    for entry in files.flatten() {
        let path = entry.path();
        if !is_spring_schemas(path) || !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let Some(resources) = path.parent().and_then(Path::parent) else { continue };
        let Ok(text) = std::fs::read_to_string(path) else { continue };
        for line in text.lines() {
            let Some((id, target)) = spring_mapping(resources, line) else { continue };
            mappings.entry(id).or_insert(target);
        }
    }
    if mappings.is_empty() {
        return None;
    }
    let escape = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;");
    let mut xml = String::from(r#"<catalog xmlns="urn:oasis:names:tc:entity:xmlns:xml:catalog">"#);
    for (id, target) in mappings {
        let uri = crate::uri::path_to_uri_string(&target);
        writeln!(xml, r#"<system systemId="{}" uri="{}"/>"#, escape(&id), escape(&uri)).ok()?;
    }
    xml.push_str("</catalog>\n");
    // A different path makes a mapping edit observable to didChangeConfiguration,
    // without overwriting another workspace's catalog in the shared process directory.
    let mut hash = DefaultHasher::new();
    xml.hash(&mut hash);
    let path = bundled.with_file_name(format!("spring-{:016x}.xml", hash.finish()));
    write_if_changed(&path, xml.as_bytes()).then_some(path)
}

fn spring_mapping(resources: &Path, line: &str) -> Option<(String, PathBuf)> {
    let (key, value) = line.trim().split_once('=')?;
    let id = key.trim_end().replace(r"\:", ":");
    let value = value.trim_start().trim_start_matches('/').replace(r"\ ", " ");
    if !(id.starts_with("http://") || id.starts_with("https://"))
        || id.contains(char::is_control)
        || value.contains(['*', '?'])
        || value.contains("${")
        || !value.ends_with(".xsd")
        || Path::new(&value).components().any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return None;
    }
    let target = dunce::canonicalize(resources.join(value)).ok()?;
    (target.starts_with(resources) && target.is_file()).then_some((id, target))
}

fn ensure_catalog() -> Option<PathBuf> {
    // Per-pid directory: shared `/tmp/openidea-xml-catalog` would let another
    // local user plant a catalog that remaps arbitrary schema URIs.
    let dir = std::env::temp_dir().join(format!("openidea-xml-catalog-{}", std::process::id()));
    if let Err(e) = ide_vfs::create_private_dir(&dir) {
        tracing::warn!("xml catalog: cannot create {}: {e}", dir.display());
        return None;
    }
    for (name, schema) in SCHEMAS {
        let xsd = dir.join(name);
        if !write_if_changed(&xsd, schema.as_bytes()) {
            tracing::warn!("xml catalog: cannot write {}", xsd.display());
            return None;
        }
    }
    let catalog = dir.join("catalog.xml");
    if !write_if_changed(&catalog, CATALOG_TEMPLATE.as_bytes()) {
        tracing::warn!("xml catalog: cannot write {}", catalog.display());
        return None;
    }
    Some(catalog)
}

fn write_if_changed(path: &Path, bytes: &[u8]) -> bool {
    if std::fs::read(path).ok().as_deref() == Some(bytes) {
        return true;
    }
    ide_vfs::write_atomic_private(path, bytes).is_ok()
}

fn path_for_settings(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_language::LanguageRegistry;

    const DOCTRINE_NS: &str = "http://doctrine-project.org/schemas/orm/doctrine-mapping";
    const DOCTRINE_SCHEMA_HTTPS: &str = "https://www.doctrine-project.org/schemas/orm/doctrine-mapping.xsd";
    const DOCTRINE_SCHEMA_HTTP: &str = "http://www.doctrine-project.org/schemas/orm/doctrine-mapping.xsd";

    #[test]
    fn bundled_xsd_keeps_http_namespace() {
        assert!(DOCTRINE_XSD.contains(&format!("targetNamespace=\"{DOCTRINE_NS}\"")));
        assert!(!DOCTRINE_XSD.contains("xmlns:xs=\"https://www.w3.org/2001/XMLSchema\""));
        assert!(!DOCTRINE_XSD.contains("targetNamespace=\"https://www.doctrine-project.org"));
    }

    #[test]
    fn catalog_maps_namespace_and_system_ids() {
        assert!(CATALOG_TEMPLATE.contains(&format!(r#"name="{DOCTRINE_NS}""#)));
        assert!(CATALOG_TEMPLATE.contains(&format!(r#"name="{DOCTRINE_SCHEMA_HTTPS}""#)));
        assert!(CATALOG_TEMPLATE.contains(&format!(r#"systemId="{DOCTRINE_SCHEMA_HTTPS}""#)));
        assert!(CATALOG_TEMPLATE.contains(&format!(r#"systemId="{DOCTRINE_SCHEMA_HTTP}""#)));
        assert_eq!(CATALOG_TEMPLATE.matches(r#"uri="doctrine-mapping.xsd""#).count(), 4);
    }

    #[test]
    fn appends_catalog_after_user_entries() {
        let reg = LanguageRegistry::load(None).unwrap();
        let xml = reg.get(&ide_core::LanguageId::new("xml")).unwrap();
        let mut cfg = xml.language_servers[0].clone();
        cfg.settings = Some(json!({"xml": {"catalogs": ["/user/catalog.xml"]}}));
        configure_lemminx_catalogs(&mut cfg, tempfile::tempdir().unwrap().path());
        let list: Vec<String> = cfg.settings.as_ref().unwrap()["xml"]["catalogs"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        assert_eq!(list.len(), 2);
        assert!(list[1].ends_with("catalog.xml"));
        assert!(list[1].contains(&format!("openidea-xml-catalog-{}", std::process::id())));
        assert_eq!(list[0], "/user/catalog.xml");
        configure_lemminx_catalogs(&mut cfg, tempfile::tempdir().unwrap().path());
        assert_eq!(cfg.settings.as_ref().unwrap()["xml"]["catalogs"].as_array().unwrap().len(), 2);

        let catalog = PathBuf::from(&list[1]);
        let body = std::fs::read_to_string(&catalog).unwrap();
        assert_eq!(body, CATALOG_TEMPLATE);
        assert!(body.contains(&format!(r#"name="{DOCTRINE_NS}""#)));
        for (name, schema) in SCHEMAS {
            assert_eq!(std::fs::read_to_string(catalog.with_file_name(name)).unwrap(), schema);
        }
    }

    /// A namespace the catalog maps to a schema of another one leaves every element unknown.
    #[test]
    fn liquibase_namespaces_map_to_their_schemas() {
        for (namespace, file) in [
            ("http://www.liquibase.org/xml/ns/dbchangelog", "liquibase-dbchangelog.xsd"),
            ("http://www.liquibase.org/xml/ns/dbchangelog-ext", "liquibase-dbchangelog-ext.xsd"),
        ] {
            assert!(CATALOG_TEMPLATE.contains(&format!(r#"<uri name="{namespace}" uri="{file}"/>"#)));
            let (_, schema) = SCHEMAS.iter().find(|(name, _)| *name == file).unwrap();
            assert!(schema.contains(&format!("targetNamespace=\"{namespace}\"")), "{file}");
        }
    }

    #[test]
    fn ignores_other_servers() {
        let reg = LanguageRegistry::load(None).unwrap();
        let yaml = reg.get(&ide_core::LanguageId::new("yaml")).unwrap();
        let mut cfg = yaml.language_servers[0].clone();
        let before = cfg.settings.clone();
        configure_lemminx_catalogs(&mut cfg, tempfile::tempdir().unwrap().path());
        assert_eq!(cfg.settings, before);
    }

    #[test]
    fn spring_catalog_tracks_module_resources_after_user_catalogs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let reg = LanguageRegistry::load(None).unwrap();
        let cfg = reg.get(&ide_core::LanguageId::new("xml")).unwrap().language_servers[0].clone();
        let catalogs = |root: &Path| {
            let mut cfg = cfg.clone();
            cfg.settings = Some(json!({"xml":{"catalogs":["/user/catalog.xml"]}}));
            configure_lemminx_catalogs(&mut cfg, root);
            cfg.settings.unwrap()["xml"]["catalogs"].clone()
        };
        let before = catalogs(root);
        for name in ["one", "two"] {
            let meta = root.join(name).join("src/main/resources/META-INF");
            std::fs::create_dir_all(&meta).unwrap();
            std::fs::write(meta.join("local schema.xsd"), "<schema/>").unwrap();
            std::fs::write(meta.join("spring.schemas"), format!(
                "http\\://example.org/{name}.xsd = /META-INF/local schema.xsd\nhttps\\://example.org/jar.xsd=META-INF/missing.xsd\n"
            )).unwrap();
        }
        let after = catalogs(root);
        assert_ne!(after, before);
        assert_eq!(after[0], "/user/catalog.xml");
        assert_eq!(after, catalogs(root));
        let body = std::fs::read_to_string(after[2].as_str().unwrap()).unwrap();
        assert_eq!(body.matches("<system ").count(), 2);
        assert!(body.contains("one.xsd") && body.contains("two.xsd") && body.contains("local%20schema.xsd"));
        std::fs::remove_file(root.join("one/src/main/resources/META-INF/spring.schemas")).unwrap();
        let changed = catalogs(root);
        assert_ne!(changed, after);
        assert!(!std::fs::read_to_string(changed[2].as_str().unwrap()).unwrap().contains("one.xsd"));
        std::fs::remove_file(root.join("two/src/main/resources/META-INF/local schema.xsd")).unwrap();
        assert_eq!(catalogs(root), before);
    }
}
