use openidea_plugin::Position;
use openidea_plugin::mock::MockHost;
use openidea_plugin::providers::{Document, InlineSuggestion, Providers};

fn suggestion(text: &str) -> InlineSuggestion {
    InlineSuggestion { insert_text: text.into(), replace: None }
}

/// Several variants, best first.
struct Variants;
impl Providers for Variants {
    fn inline_completions(&mut self, _: &Document, _: Position) -> Vec<InlineSuggestion> {
        (0..10).map(|i| suggestion(&format!("v{i}"))).collect()
    }
}

/// A provider written before API 1.26: only `inline_completion`.
struct One;
impl Providers for One {
    fn inline_completion(&mut self, _: &Document, _: Position) -> Option<InlineSuggestion> {
        Some(suggestion("a + b"))
    }
}

/// Ghost text declared but nothing overridden.
struct Silent;
impl Providers for Silent {}

#[test]
fn inline_completions_list_variants_and_default_to_inline_completion() {
    let mock = MockHost::install();
    assert_eq!(mock.inline_completions(&mut Variants, Position::new(0, 0)), None, "no editor");
    mock.open_editor("/p/a.rs", "rust", "let x = ", &[]);
    let texts: Vec<_> = mock
        .inline_completions(&mut Variants, Position::new(0, 8))
        .unwrap()
        .into_iter()
        .map(|s| s.insert_text)
        .collect();
    assert_eq!(texts, ["v0", "v1", "v2", "v3", "v4", "v5", "v6", "v7"], "the first 8");
    assert_eq!(mock.inline_completions(&mut One, Position::new(0, 8)).unwrap(), [suggestion("a + b")]);
    assert!(mock.inline_completions(&mut Silent, Position::new(0, 8)).unwrap().is_empty());
}
