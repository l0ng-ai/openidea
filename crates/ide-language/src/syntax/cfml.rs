//! CFML: the `cfml` grammar keeps `<cfscript>` blocks and script-style components as opaque
//! text, which the `cfscript` grammar parses.

use crate::ScriptRegion;
use ide_core::LanguageId;
use tree_sitter::{Node, Tree};

pub(crate) const SCRIPT_GRAMMAR: &str = "cfscript";

pub(crate) fn script_regions(tree: &Tree, text: &str) -> Vec<ScriptRegion> {
    let mut regions = Vec::new();
    collect(tree.root_node(), text, &mut regions);
    regions
}

fn collect(node: Node, text: &str, regions: &mut Vec<ScriptRegion>) {
    if matches!(node.kind(), "cf_script_content" | "cf_component_content") {
        if let Some(script) = text.get(node.start_byte()..node.end_byte()) {
            regions.push(ScriptRegion {
                base: node.start_byte(),
                language: LanguageId::new(SCRIPT_GRAMMAR),
                text: script.to_owned(),
            });
        }
        return;
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect(child, text, regions);
    }
}
