//! A Blade view served by a PHP server that reads it as PHP (Intelephense, PHPantom, …).
//!
//! Such a server checks the view's HTML, its `<script>` as JavaScript and its `<style>` as
//! CSS, as it does in a PHP file, but Blade syntax is no part of that markup: a `{{-- --}}`
//! comment around a `<script>` tag opens a script that runs to the end of the file, and an
//! echo (`{{ $count }}`) or a directive (`@json`, `@if`) inside a script is a JavaScript
//! syntax error. Those embedded-language reports are dropped; the server's PHP problems stay.

use crate::LspManager;
use ide_core::LanguageId;
use ide_language::LanguageRegistry;
use lsp_types as lsp;
use std::path::Path;

const BLADE: &str = "blade";
/// The `source` of the embedded-language reports (`intelephense` for its PHP ones).
const EMBEDDED_SOURCES: [&str; 3] = ["javascript", "css", "html"];

impl LspManager {
    /// Drops `server`'s HTML, CSS and JavaScript reports on `path` when it is a Blade view the
    /// server reads as PHP.
    pub(crate) fn drop_blade_markup_checks(&self, server: &str, path: &Path, diagnostics: &mut Vec<lsp::Diagnostic>) {
        if !diagnostics.iter().any(embedded_check) {
            return;
        }
        let open = self.docs.lock().values().find(|d| d.path == path).map(|d| d.language.clone());
        let language = open.unwrap_or_else(|| self.languages.detect(path, None));
        if read_as_php(&self.languages, &language, server) {
            diagnostics.retain(|d| !embedded_check(d));
        }
    }
}

/// Whether `server` is told a `language` document is another language: a Blade view it reads as PHP.
fn read_as_php(languages: &LanguageRegistry, language: &LanguageId, server: &str) -> bool {
    language.as_str() == BLADE && languages.server_language_id(language, server) != BLADE
}

/// Whether `diagnostic` comes from the server's HTML, CSS or JavaScript check of the markup.
fn embedded_check(diagnostic: &lsp::Diagnostic) -> bool {
    diagnostic.source.as_deref().is_some_and(|s| EMBEDDED_SOURCES.contains(&s))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn diagnostic(source: Option<&str>) -> lsp::Diagnostic {
        lsp::Diagnostic {
            source: source.map(str::to_owned),
            message: "Expression expected.".into(),
            ..Default::default()
        }
    }

    #[test]
    fn only_the_markup_checks_are_dropped() {
        for source in ["javascript", "css", "html"] {
            assert!(embedded_check(&diagnostic(Some(source))), "{source}");
        }
        assert!(!embedded_check(&diagnostic(Some("intelephense"))));
        assert!(!embedded_check(&diagnostic(None)));
    }

    #[test]
    fn only_servers_that_read_the_view_as_php() {
        let languages = LanguageRegistry::load(None).unwrap();
        let blade = LanguageId::new("blade");
        assert!(read_as_php(&languages, &blade, "intelephense"));
        assert!(read_as_php(&languages, &blade, "phpantom"));
        // Phoxite knows Blade: its reports are about the view itself.
        assert!(!read_as_php(&languages, &blade, "phoxite"));
        assert!(!read_as_php(&languages, &LanguageId::new("php"), "intelephense"));
    }
}
