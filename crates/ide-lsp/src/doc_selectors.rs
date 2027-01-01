//! Documents a server asks for itself: its `client/registerCapability` requests that carry
//! a `documentSelector` (a PHP server on the YAML files of a Drupal project). They say
//! which documents of other languages the server is sent; its capabilities stay as it
//! announced them at startup, so taking a registration back takes nothing else away.

use crate::uri;
use globset::{GlobBuilder, GlobMatcher};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const DID_OPEN: &str = "textDocument/didOpen";

struct Filter {
    language: Option<String>,
    pattern: Option<Pattern>,
}

/// A glob, matched against the whole path or, for a relative pattern, the path below its base.
struct Pattern {
    base: Option<PathBuf>,
    glob: GlobMatcher,
}

impl Pattern {
    fn matches(&self, path: &Path) -> bool {
        match &self.base {
            Some(base) => path.strip_prefix(base).is_ok_and(|rel| self.glob.is_match(slashed(rel))),
            None => self.glob.is_match(slashed(path)),
        }
    }
}

fn slashed(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Registrations by id, each with its method.
#[derive(Default)]
pub struct DocumentSelectors(BTreeMap<String, (String, Vec<Filter>)>);

impl DocumentSelectors {
    /// Keeps the registration when it has a document selector; `false` when it has none
    /// (it then applies to every document, as a capability does).
    pub fn register(&mut self, id: &str, method: &str, options: Option<&Value>) -> bool {
        let Some(selector) = options.and_then(|o| o.get("documentSelector")).filter(|value| !value.is_null()) else {
            return false;
        };
        let filters = selector.as_array().into_iter().flatten().filter_map(parse).collect();
        self.0.insert(id.to_owned(), (method.to_owned(), filters));
        true
    }

    /// Whether `id` was one of these registrations.
    pub fn unregister(&mut self, id: &str) -> bool {
        self.0.remove(id).is_some()
    }

    /// Whether the server asked to be sent the `language` document at `path`.
    pub fn opens(&self, language: &str, path: &Path) -> bool {
        self.0.values().filter(|(method, _)| method == DID_OPEN).flat_map(|(_, filters)| filters).any(|filter| {
            filter.language.as_deref().is_none_or(|l| l == language)
                && filter.pattern.as_ref().is_none_or(|p| p.matches(path))
        })
    }
}

/// A filter of a document selector. `None`, so that it takes no document, for one of another
/// scheme than `file`, for one that names nothing (it would take every document), and for
/// one with a part this cannot read (a notebook's cells, a value of another type): leaving
/// that part out would send the server documents it did not ask for.
fn parse(filter: &Value) -> Option<Filter> {
    let filter = filter.as_object()?;
    if filter.contains_key("notebook") {
        return None;
    }
    // An absent part does not restrict; one of another type than the protocol's is not read.
    let text = |key: &str| match filter.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(value)) => Some(Some(value.as_str())),
        Some(_) => None,
    };
    if text("scheme")?.is_some_and(|scheme| scheme != "file") {
        return None;
    }
    let language = text("language")?.map(str::to_owned);
    let pattern = match filter.get("pattern") {
        None | Some(Value::Null) => None,
        Some(Value::String(glob)) => Some(Pattern { base: None, glob: matcher(glob)? }),
        Some(relative) => {
            // `{ baseUri, pattern }`, the base a `WorkspaceFolder` or a URI.
            let base = relative.get("baseUri")?;
            let base = uri::uri_to_path(base.get("uri").unwrap_or(base).as_str()?)?;
            let base = ide_core::canonicalize(&base).unwrap_or(base);
            Some(Pattern { base: Some(base), glob: matcher(relative.get("pattern")?.as_str()?)? })
        }
    };
    (language.is_some() || pattern.is_some()).then_some(Filter { language, pattern })
}

fn matcher(glob: &str) -> Option<GlobMatcher> {
    Some(GlobBuilder::new(glob).literal_separator(true).build().ok()?.compile_matcher())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_document_registrations_with_a_selector_are_kept() {
        let mut selectors = DocumentSelectors::default();
        assert!(!selectors.register("a", DID_OPEN, None));
        assert!(!selectors.register("a", DID_OPEN, Some(&json!({ "documentSelector": null }))));
        assert!(!selectors.unregister("a"));
        // A malformed selector is still scoped, so it cannot become a global registration.
        assert!(selectors.register("bad", DID_OPEN, Some(&json!({ "documentSelector": "yaml" }))));
        assert!(!selectors.opens("yaml", Path::new("/site/file.yml")));
        assert!(selectors.unregister("bad"));
        let yaml = json!({ "documentSelector": [
            { "scheme": "file", "pattern": "**/*.yml" },
            { "scheme": "file", "language": "javascript" },
            { "scheme": "untitled", "language": "php" },
            { "scheme": "file" },
        ] });
        assert!(selectors.register("open", DID_OPEN, Some(&yaml)));
        assert!(selectors.register(
            "hover",
            "textDocument/hover",
            Some(&json!({ "documentSelector": [{ "language": "xml" }] }))
        ));
        let opens = |s: &DocumentSelectors, language: &str, path: &str| s.opens(language, Path::new(path));
        assert!(opens(&selectors, "yaml", "/site/modules/blog/blog.services.yml"));
        assert!(opens(&selectors, "yaml", r"C:\site\modules\blog\blog.routing.yml"));
        assert!(opens(&selectors, "javascript", "/site/assets/app.js"));
        // Another scheme, a filter that names nothing, and a method other than `didOpen`.
        assert!(!opens(&selectors, "php", "/site/index.php"));
        assert!(!opens(&selectors, "xml", "/site/etc/di.xml"));
        assert!(!opens(&selectors, "yaml", "/site/config.yaml"));
        assert!(selectors.unregister("open") && !selectors.unregister("open"));
        assert!(!opens(&selectors, "yaml", "/site/modules/blog/blog.services.yml"));
        assert!(selectors.unregister("hover"));
    }

    #[test]
    fn a_filter_keeps_every_restriction_or_takes_nothing() {
        let opens = |filter: Value, language: &str, path: &str| {
            let mut selectors = DocumentSelectors::default();
            selectors.register("open", DID_OPEN, Some(&json!({ "documentSelector": [filter] })));
            selectors.opens(language, Path::new(path))
        };
        // A relative pattern is matched below its base, a URI or a workspace folder.
        let base = uri::path_to_uri(Path::new("/site/modules"));
        for base in [json!(base), json!({ "uri": base, "name": "modules" })] {
            let relative =
                json!({ "language": "yaml", "pattern": { "baseUri": base, "pattern": "**/*.services.yml" } });
            assert!(opens(relative.clone(), "yaml", "/site/modules/blog/blog.services.yml"));
            assert!(!opens(relative.clone(), "yaml", "/site/themes/x/x.services.yml"));
            assert!(!opens(relative.clone(), "yaml", "/site/modules/blog/blog.routing.yml"));
            assert!(!opens(relative, "xml", "/site/modules/blog/blog.services.yml"));
        }
        // A part that cannot be read does not widen the filter to the rest of it.
        let unread = [
            json!({ "language": "yaml", "pattern": { "pattern": "**/*.yml" } }),
            json!({ "language": "yaml", "pattern": { "baseUri": 1, "pattern": "**/*.yml" } }),
            json!({ "language": "yaml", "pattern": { "baseUri": base } }),
            json!({ "language": "yaml", "pattern": 7 }),
            json!({ "language": "yaml", "pattern": "[" }),
            json!({ "language": "yaml", "scheme": ["file"] }),
            json!({ "language": ["yaml"], "pattern": "**/*.yml" }),
            json!({ "language": "yaml", "notebook": "jupyter-notebook" }),
            json!({ "pattern": { "baseUri": base, "pattern": 7 } }),
            json!({ "scheme": "file" }),
            json!("yaml"),
        ];
        for filter in unread {
            assert!(!opens(filter.clone(), "yaml", "/site/modules/blog/blog.services.yml"), "{filter}");
        }
        // Absent and null parts do not restrict.
        assert!(opens(json!({ "language": "yaml", "scheme": null, "pattern": null }), "yaml", "/site/a.yml"));
        assert!(opens(json!({ "scheme": "file", "pattern": "**/*.yml" }), "yaml", "/site/a.yml"));
    }
}
