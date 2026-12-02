//! Documents a server asks for itself: its `client/registerCapability` requests that carry
//! a `documentSelector` (a PHP server on the YAML files of a Drupal project). They say
//! which documents of other languages the server is sent; its capabilities stay as it
//! announced them at startup, so taking a registration back takes nothing else away.

use globset::{GlobBuilder, GlobMatcher};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

const DID_OPEN: &str = "textDocument/didOpen";

struct Filter {
    language: Option<String>,
    pattern: Option<GlobMatcher>,
}

/// Registrations by id, each with its method.
#[derive(Default)]
pub struct DocumentSelectors(BTreeMap<String, (String, Vec<Filter>)>);

impl DocumentSelectors {
    /// Keeps the registration when it has a document selector; `false` when it has none
    /// (it then applies to every document, as a capability does).
    pub fn register(&mut self, id: &str, method: &str, options: Option<&Value>) -> bool {
        let Some(selector) = options.and_then(|o| o.get("documentSelector")).and_then(Value::as_array) else {
            return false;
        };
        self.0.insert(id.to_owned(), (method.to_owned(), selector.iter().filter_map(parse).collect()));
        true
    }

    /// Whether `id` was one of these registrations.
    pub fn unregister(&mut self, id: &str) -> bool {
        self.0.remove(id).is_some()
    }

    /// Whether the server asked to be sent the `language` document at `path`.
    pub fn opens(&self, language: &str, path: &Path) -> bool {
        let path = path.to_string_lossy().replace('\\', "/");
        self.0.values().filter(|(method, _)| method == DID_OPEN).flat_map(|(_, filters)| filters).any(|filter| {
            filter.language.as_deref().is_none_or(|l| l == language)
                && filter.pattern.as_ref().is_none_or(|p| p.is_match(&path))
        })
    }
}

/// A filter of a document selector; `None` for one of another scheme than `file`, and for
/// one that names nothing (it would take every document).
fn parse(filter: &Value) -> Option<Filter> {
    if filter.get("scheme").and_then(Value::as_str).is_some_and(|scheme| scheme != "file") {
        return None;
    }
    let language = filter.get("language").and_then(Value::as_str).map(str::to_owned);
    let pattern = match filter.get("pattern").and_then(Value::as_str) {
        Some(pattern) => Some(GlobBuilder::new(pattern).literal_separator(true).build().ok()?.compile_matcher()),
        None => None,
    };
    (language.is_some() || pattern.is_some()).then_some(Filter { language, pattern })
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
}
