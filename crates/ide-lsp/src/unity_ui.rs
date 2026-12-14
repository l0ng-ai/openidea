//! Built-in code intelligence for UI Toolkit's USS and UXML.
//!
//! Neither language has a language server. Completion and hover come from the
//! tables in [`ide_language::ui_toolkit`]; USS outline is built in too, while
//! UXML gets its element outline from the bundled XML grammar.

use crate::types::{CompletionItem, CompletionKind, CompletionList, Hover, Markup};
use ide_core::{LanguageId, ServerId};
use ide_language::ui_toolkit::{self, UnityKind};

/// Built-in items use the non-LSP server id, like plugin items.
const BUILTIN_SERVER: ServerId = ServerId(0);

fn item_kind(kind: UnityKind) -> CompletionKind {
    match kind {
        UnityKind::Property | UnityKind::Attribute => CompletionKind::Property,
        UnityKind::Element => CompletionKind::Class,
    }
}

fn completion_item(doc: &ui_toolkit::SymbolDoc) -> CompletionItem {
    CompletionItem {
        label: doc.name.to_string(),
        label_detail: None,
        label_description: None,
        detail: Some(doc.category.to_string()),
        kind: Some(item_kind(doc.kind)),
        documentation: Some(Markup { kind: "markdown".into(), value: doc.docs.to_string() }),
        sort_text: None,
        filter_text: None,
        preselect: false,
        deprecated: false,
        insert_text: doc.name.to_string(),
        is_snippet: false,
        replace_range: None,
        replace_range_tab: None,
        additional_edits: Vec::new(),
        commit_characters: Vec::new(),
        command: None,
        data: None,
        server: BUILTIN_SERVER,
        distance: None,
    }
}

/// Completion for a USS or UXML document; `None` for other languages.
pub(crate) fn completion(language: &LanguageId, text: &str, offset: usize) -> Option<CompletionList> {
    let docs = ui_toolkit::completion(language.as_str(), text, offset)?;
    Some(CompletionList { is_incomplete: false, items: docs.into_iter().map(completion_item).collect() })
}

/// Hover documentation for a USS or UXML document.
pub(crate) fn hover(language: &LanguageId, text: &str, offset: usize) -> Option<Hover> {
    let (markdown, range) = ui_toolkit::hover(language.as_str(), text, offset)?;
    Some(Hover { contents: Markup { kind: "markdown".into(), value: markdown }, range: Some(range) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_in_completion_items_carry_documentation() {
        let uss = completion(&LanguageId::new("uss"), "col", 3).unwrap();
        let item = uss.items.iter().find(|item| item.label == "color").unwrap();
        assert_eq!(item.kind, Some(CompletionKind::Property));
        assert_eq!(item.detail.as_deref(), Some("USS property"));
        assert!(item.documentation.as_ref().unwrap().value.contains("Text colour"));
        assert_eq!(item.server, BUILTIN_SERVER);

        let uxml = completion(&LanguageId::new("uxml"), "<ui:But", 7).unwrap();
        assert_eq!(uxml.items.len(), 1);
        assert_eq!(uxml.items[0].label, "Button");
        assert_eq!(uxml.items[0].kind, Some(CompletionKind::Class));

        assert!(completion(&LanguageId::new("hlsl"), "lerp", 4).is_none());
    }

    #[test]
    fn built_in_hover_documents_ui_toolkit_symbols() {
        let language = LanguageId::new("uxml");
        let result = hover(&language, "<ui:Button />", 8).unwrap();
        assert_eq!(result.contents.kind, "markdown");
        assert!(result.contents.value.contains("UXML element"));
        assert!(result.range.is_some());

        assert!(hover(&LanguageId::new("uss"), "unknown", 3).is_none());
    }
}
