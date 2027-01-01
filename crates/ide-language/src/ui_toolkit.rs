//! UI Toolkit USS and UXML: built-in completion, hover and selector outline data.
//!
//! Neither language starts a language server: the editor highlights USS with
//! its CSS mode and UXML with its XML mode (and the bundled XML grammar gives
//! the element outline). The IDE answers completion and hover from the Unity
//! vocabulary in the tables below.

use crate::syntax::lines::LineIndex;
use ide_core::{OutlineItem, Range, SymbolKind};

pub const USS: &str = "uss";
pub const UXML: &str = "uxml";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnityKind {
    Property,
    Element,
    Attribute,
}

pub struct SymbolDoc {
    pub name: &'static str,
    pub kind: UnityKind,
    pub category: &'static str,
    pub docs: &'static str,
}

const fn uss_property(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Property, category: "USS property", docs }
}

const fn uxml_element(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Element, category: "UXML element", docs }
}

const fn uxml_attribute(name: &'static str, docs: &'static str) -> SymbolDoc {
    SymbolDoc { name, kind: UnityKind::Attribute, category: "UXML attribute", docs }
}

const USS_PROPERTIES: &[SymbolDoc] = &[
    uss_property("align-items", "Aligns children on the cross axis."),
    uss_property("align-self", "Overrides the parent's `align-items` for this element."),
    uss_property("background-color", "Background colour, e.g. `#ff0000` or `rgb(255, 0, 0)`."),
    uss_property("background-image", "A texture or SVG used as the background."),
    uss_property("background-position", "Where the background image is drawn."),
    uss_property("background-repeat", "Whether the background image repeats."),
    uss_property("border-bottom-color", "Colour of the bottom border."),
    uss_property("border-bottom-left-radius", "Radius of the bottom-left corner."),
    uss_property("border-bottom-right-radius", "Radius of the bottom-right corner."),
    uss_property("border-bottom-width", "Width of the bottom border."),
    uss_property("border-color", "Colour of all four borders."),
    uss_property("border-left-color", "Colour of the left border."),
    uss_property("border-left-width", "Width of the left border."),
    uss_property("border-radius", "Radius of all four corners."),
    uss_property("border-right-color", "Colour of the right border."),
    uss_property("border-right-width", "Width of the right border."),
    uss_property("border-top-color", "Colour of the top border."),
    uss_property("border-top-left-radius", "Radius of the top-left corner."),
    uss_property("border-top-right-radius", "Radius of the top-right corner."),
    uss_property("border-top-width", "Width of the top border."),
    uss_property("border-width", "Width of all four borders."),
    uss_property("bottom", "Offset from the parent's bottom edge when positioned."),
    uss_property("color", "Text colour."),
    uss_property("cursor", "Mouse cursor over the element."),
    uss_property("display", "`flex` or `none`."),
    uss_property("flex", "Shorthand for `flex-grow`, `flex-shrink` and `flex-basis`."),
    uss_property("flex-basis", "Initial main-axis size."),
    uss_property("flex-direction", "`row`, `row-reverse`, `column` or `column-reverse`."),
    uss_property("flex-grow", "How much free space this item takes."),
    uss_property("flex-shrink", "How much this item shrinks when space is short."),
    uss_property("flex-wrap", "`nowrap` or `wrap`."),
    uss_property("font-size", "Text size in pixels."),
    uss_property("height", "Element height."),
    uss_property("justify-content", "Distributes children on the main axis."),
    uss_property("left", "Offset from the parent's left edge when positioned."),
    uss_property("letter-spacing", "Extra space between characters."),
    uss_property("margin", "Outer space on all four sides."),
    uss_property("margin-bottom", "Outer space below the element."),
    uss_property("margin-left", "Outer space to the left."),
    uss_property("margin-right", "Outer space to the right."),
    uss_property("margin-top", "Outer space above the element."),
    uss_property("max-height", "Maximum height."),
    uss_property("max-width", "Maximum width."),
    uss_property("min-height", "Minimum height."),
    uss_property("min-width", "Minimum width."),
    uss_property("opacity", "Opacity from 0 to 1."),
    uss_property("overflow", "How content outside the box is handled."),
    uss_property("padding", "Inner space on all four sides."),
    uss_property("padding-bottom", "Inner space below the content."),
    uss_property("padding-left", "Inner space to the left of the content."),
    uss_property("padding-right", "Inner space to the right of the content."),
    uss_property("padding-top", "Inner space above the content."),
    uss_property("position", "`relative` or `absolute`."),
    uss_property("right", "Offset from the parent's right edge when positioned."),
    uss_property("rotate", "Rotation around the Z axis."),
    uss_property("scale", "Scale on the X and Y axes."),
    uss_property("text-overflow", "How overflowing text is shown."),
    uss_property("top", "Offset from the parent's top edge when positioned."),
    uss_property("transition-delay", "Delay before a transition starts."),
    uss_property("transition-duration", "How long a transition runs."),
    uss_property("transition-property", "Property the transition applies to."),
    uss_property("translate", "Translation on the X and Y axes."),
    uss_property("visibility", "`visible` or `hidden`."),
    uss_property("white-space", "How whitespace and wrapping are handled."),
    uss_property("width", "Element width."),
    uss_property("-unity-background-image-tint-color", "Tint applied to the background image."),
    uss_property("-unity-background-scale-mode", "How the background image is scaled to fit the element."),
    uss_property("-unity-font", "Font asset used for text."),
    uss_property("-unity-font-definition", "Font definition used for text."),
    uss_property("-unity-font-style", "`normal`, `bold`, `italic` or `bold-and-italic`."),
    uss_property("-unity-overflow-clip-box", "The box used to clip overflowing content."),
    uss_property("-unity-paragraph-spacing", "Space between paragraphs."),
    uss_property("-unity-slice-bottom", "Bottom slice of a 9-sliced background."),
    uss_property("-unity-slice-left", "Left slice of a 9-sliced background."),
    uss_property("-unity-slice-right", "Right slice of a 9-sliced background."),
    uss_property("-unity-slice-scale", "Scale of a 9-sliced background's slices."),
    uss_property("-unity-slice-top", "Top slice of a 9-sliced background."),
    uss_property("-unity-text-align", "Horizontal and vertical text alignment."),
    uss_property("-unity-text-generator", "Text generator used for this label."),
    uss_property("-unity-text-outline-color", "Colour of the text outline."),
    uss_property("-unity-text-outline-width", "Width of the text outline."),
];

const UXML_ELEMENTS: &[SymbolDoc] = &[
    uxml_element("VisualElement", "The base UI Toolkit element: a container with layout and styling."),
    uxml_element("Label", "Displays read-only text."),
    uxml_element("Button", "A clickable button."),
    uxml_element("TextField", "A single-line or multi-line text input."),
    uxml_element("Toggle", "A boolean checkbox."),
    uxml_element("Slider", "A draggable numeric slider."),
    uxml_element("SliderInt", "A draggable integer slider."),
    uxml_element("MinMaxSlider", "A range with two handles."),
    uxml_element("ScrollView", "A scrollable container."),
    uxml_element("ListView", "A virtualized list."),
    uxml_element("TreeView", "A virtualized tree."),
    uxml_element("Foldout", "A collapsible section."),
    uxml_element("Image", "Draws a texture or sprite."),
    uxml_element("ProgressBar", "A progress indicator."),
    uxml_element("DropdownField", "A choice from a fixed list."),
    uxml_element("EnumField", "A choice backed by an enum."),
    uxml_element("ObjectField", "A Unity object reference field."),
    uxml_element("ColorField", "A colour picker field."),
    uxml_element("Vector2Field", "A two-component vector field."),
    uxml_element("Vector3Field", "A three-component vector field."),
    uxml_element("Style", "Imports a USS stylesheet into the document."),
    uxml_element("Template", "Imports another UXML document as a template."),
    uxml_element("Bindings", "Binds elements to serialized data."),
    uxml_element("AttributeOverrides", "Overrides attributes of a template instance."),
    uxml_element("UXML", "The document root."),
];

const UXML_ATTRIBUTES: &[SymbolDoc] = &[
    uxml_attribute("name", "The element's name, used by `UQuery` and `Q<T>(\"name\")`."),
    uxml_attribute("class", "Space-separated USS classes."),
    uxml_attribute("style", "Inline USS declarations."),
    uxml_attribute("text", "The text shown by a label or button."),
    uxml_attribute("binding-path", "Serialized property path for runtime binding."),
    uxml_attribute("picking-mode", "`Position` or `Ignore`: whether the element receives pointer events."),
    uxml_attribute("tooltip", "Text shown when the pointer rests on the element."),
    uxml_attribute("focusable", "Whether the element can take keyboard focus."),
    uxml_attribute("tabindex", "Order in the window's focus ring."),
    uxml_attribute("view-data-key", "Key used to persist view data such as scroll position."),
    uxml_attribute("src", "The USS or UXML asset imported by a `Style` or `Template`."),
];

/// Completion candidates for `language` at `offset`, filtered by the typed prefix.
pub fn completion(language: &str, text: &str, offset: usize) -> Option<Vec<&'static SymbolDoc>> {
    let table: &[SymbolDoc] = match language {
        USS => USS_PROPERTIES,
        UXML => match uxml_completion_context(text, offset) {
            Some(UxmlContext::Element) => UXML_ELEMENTS,
            Some(UxmlContext::Attribute) => UXML_ATTRIBUTES,
            None => return Some(Vec::new()),
        },
        _ => return None,
    };
    let prefix = word_prefix(text, offset).to_ascii_lowercase();
    let mut out: Vec<&SymbolDoc> =
        table.iter().filter(|doc| prefix.is_empty() || doc.name.to_ascii_lowercase().starts_with(&prefix)).collect();
    out.sort_by_key(|doc| doc.name.to_ascii_lowercase());
    out.dedup_by_key(|doc| doc.name);
    Some(out)
}

/// Hover documentation for the USS property or UXML element/attribute under `offset`.
pub fn hover(language: &str, text: &str, offset: usize) -> Option<(String, Range)> {
    if !matches!(language, USS | UXML) {
        return None;
    }
    let (word, range) = word_at(text, offset)?;
    let doc = match language {
        USS => USS_PROPERTIES.iter().find(|doc| doc.name.eq_ignore_ascii_case(word))?,
        UXML => {
            let local = word.rsplit(':').next().unwrap_or(word);
            UXML_ELEMENTS
                .iter()
                .find(|doc| doc.name.eq_ignore_ascii_case(local))
                .or_else(|| UXML_ATTRIBUTES.iter().find(|doc| doc.name.eq_ignore_ascii_case(local)))?
        }
        _ => return None,
    };
    Some((format!("**{}** — {}\n\n{}", doc.name, doc.category, doc.docs), range))
}

/// Selector outline of a USS stylesheet.
pub fn outline(language: &str, text: &str) -> Vec<OutlineItem> {
    if language != USS {
        return Vec::new();
    }
    let index = LineIndex::new(text);
    let mut out = Vec::new();
    let mut at = 0;
    for raw in text.split_inclusive('\n') {
        let line = raw.trim_end_matches(['\n', '\r']);
        let trimmed = line.trim();
        let start = at;
        at += raw.len();
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with("/*")
            || trimmed.starts_with('*')
            || trimmed.starts_with('@')
        {
            continue;
        }
        let Some(brace) = trimmed.find('{') else { continue };
        let selector = trimmed[..brace].trim();
        if selector.is_empty() || selector.contains(';') {
            continue;
        }
        let name_start = start + line.find(selector).unwrap_or(0);
        out.push(OutlineItem {
            name: selector.to_string(),
            detail: Some("USS selector".into()),
            kind: SymbolKind::Class,
            range: index.range(start, start + line.trim_end().len()),
            selection_range: index.range(name_start, name_start + selector.len()),
            children: Vec::new(),
            visibility: None,
            implements: None,
            self_type: None,
            flavor: None,
        });
    }
    out
}

enum UxmlContext {
    Element,
    Attribute,
}

/// Whether `offset` is naming an element or an attribute inside a UXML opening tag.
fn uxml_completion_context(text: &str, offset: usize) -> Option<UxmlContext> {
    let offset = offset.min(text.len());
    let before = &text[..offset];
    let open = before.rfind('<')?;
    if before.rfind('>').is_some_and(|close| close > open) {
        return None;
    }
    let inside = &before[open + 1..];
    if inside.starts_with('/') || inside.starts_with('!') || inside.starts_with('?') {
        return None;
    }
    Some(if inside.chars().any(char::is_whitespace) { UxmlContext::Attribute } else { UxmlContext::Element })
}

pub fn word_prefix(text: &str, offset: usize) -> &str {
    let offset = offset.min(text.len());
    let mut start = offset;
    while start > 0 {
        let ch = text[..start].chars().next_back().unwrap_or(' ');
        if ch.is_alphanumeric() || ch == '_' || ch == '-' {
            start -= ch.len_utf8();
        } else {
            break;
        }
    }
    &text[start..offset]
}

fn word_at(text: &str, offset: usize) -> Option<(&str, Range)> {
    let offset = offset.min(text.len());
    let word_char = |ch: char| ch.is_alphanumeric() || ch == '_' || ch == '-';
    let mut start = offset;
    while start > 0 {
        let ch = text[..start].chars().next_back()?;
        if word_char(ch) {
            start -= ch.len_utf8();
        } else {
            break;
        }
    }
    let mut end = offset;
    while end < text.len() {
        let ch = text[end..].chars().next()?;
        if word_char(ch) {
            end += ch.len_utf8();
        } else {
            break;
        }
    }
    if start == end {
        return None;
    }
    let index = LineIndex::new(text);
    Some((&text[start..end], index.range(start, end)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::SymbolKind;

    fn names(docs: &[&'static SymbolDoc]) -> Vec<&'static str> {
        docs.iter().map(|doc| doc.name).collect()
    }

    #[test]
    fn completes_uss_properties_and_uxml_elements_and_attributes() {
        let uss = completion(USS, "col", 3).unwrap();
        assert!(names(&uss).contains(&"color"), "{:?}", names(&uss));
        assert!(names(&uss).iter().all(|name| name.to_ascii_lowercase().starts_with("col")), "{:?}", names(&uss));
        let unity = completion(USS, "-unity-f", 8).unwrap();
        assert!(names(&unity).contains(&"-unity-font-style"), "{:?}", names(&unity));

        let elements = completion(UXML, "<ui:But", 7).unwrap();
        assert_eq!(names(&elements), ["Button"]);
        let attributes = completion(UXML, "<ui:Button bin", 14).unwrap();
        assert_eq!(names(&attributes), ["binding-path"]);
        let after_space = completion(UXML, "<ui:Button ", 11).unwrap();
        assert!(names(&after_space).contains(&"tooltip"), "{:?}", names(&after_space));
        assert!(completion(UXML, "</ui:", 5).unwrap().is_empty(), "closing tags do not complete");
    }

    #[test]
    fn hover_documents_uss_and_uxml() {
        let uss = hover(USS, "color: red;", 2).unwrap();
        assert!(uss.0.contains("USS property"), "{}", uss.0);
        assert_eq!(uss.1.start, ide_core::Pos::new(0, 0));

        let element = hover(UXML, "<ui:Button />", 8).unwrap();
        assert!(element.0.contains("UXML element"), "{}", element.0);
        assert!(element.0.contains("**Button**"), "{}", element.0);

        let attribute = hover(UXML, "<ui:Button binding-path=\"x\" />", 14).unwrap();
        assert!(attribute.0.contains("UXML attribute"), "{}", attribute.0);
        assert!(hover(USS, "not-a-property", 3).is_none());
    }

    #[test]
    fn uss_outline_lists_selectors() {
        let text = "// note\n.button {\n  color: red;\n}\n#panel, .card:hover {\n  width: 10px;\n}\n@media (min-width: 1px) {\n}\n";
        let items = outline(USS, text);
        let found: Vec<_> = items.iter().map(|i| (i.name.as_str(), i.kind)).collect();
        assert_eq!(found, [(".button", SymbolKind::Class), ("#panel, .card:hover", SymbolKind::Class)]);
    }

    #[test]
    fn other_languages_have_no_ui_toolkit_data() {
        assert!(completion("shaderlab", "Shader", 6).is_none());
        assert!(hover("hlsl", "float4", 3).is_none());
        assert!(outline(UXML, "<ui:UXML />").is_empty());
    }
}
