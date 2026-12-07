//! API 1.4 language features. Results are bounded and checked against the snapshot.
use super::{PluginHost, ProviderKind};
use ide_core::{IdeResult, Pos, Range};
use ide_plugin::{ProviderDocument, language_features::*};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

pub(crate) fn valid_range(doc: &ProviderDocument, range: Range) -> bool {
    valid_range_in(&ide_text::Document::new(&doc.text), range)
}
pub(super) fn valid_range_in(text: &ide_text::Document, range: Range) -> bool {
    if range.start > range.end {
        return false;
    }
    [range.start, range.end].iter().all(|p| text.offset_to_pos(text.pos_to_offset(*p)) == *p)
}

impl PluginHost {
    pub fn language_format(
        &self,
        id: &str,
        project: Option<PathBuf>,
        doc: &ProviderDocument,
        range: Option<Range>,
        options: FormatOptions,
    ) -> IdeResult<Vec<ide_core::TextEdit>> {
        let candidates = if let Some(r) = range {
            self.feature_documents(doc, Some(r.start))
        } else {
            vec![(doc.clone(), super::injections::Bounds::unrestricted())]
        };
        let (target, bounds) = candidates
            .into_iter()
            .find(|(d, b)| {
                range.is_none_or(|r| b.contains(r))
                    && self
                        .provider_plugins(ProviderKind::Formatting, &d.language)
                        .iter()
                        .any(|p| p.id() == id && p.dev_root.as_ref().is_none_or(|r| d.path.starts_with(r)))
            })
            .ok_or_else(|| ide_core::IdeError::not_found("The selected plugin formatter is unavailable"))?;
        let text = ide_text::Document::new(&target.text);
        let d = Arc::new(target);
        let edits = self.code_call(id, ide_plugin::Invocation::default(), "formatting", move |rt, _| {
            rt.language_format(project.as_deref(), &d, range, options.clone(), std::time::Duration::from_secs(5))
        })?;
        if edits.iter().any(|e| !valid_range_in(&text, e.range) || !bounds.contains(e.range)) {
            return Err(ide_core::IdeError::invalid("Plugin formatter returned an invalid range"));
        }
        let mut ranges: Vec<_> = edits.iter().map(|e| e.range).collect();
        ranges.sort();
        if ranges.windows(2).any(|p| p[0].end > p[1].start) {
            return Err(ide_core::IdeError::invalid("Plugin formatter returned overlapping edits"));
        }
        Ok(edits)
    }
    pub fn language_signature_help(&self, doc: &ProviderDocument, at: Pos) -> Option<SignatureHelp> {
        for (d, _bounds) in self.feature_documents(doc, Some(at)) {
            let snapshot = d.clone();
            let d = Arc::new(d);
            let results = self.document_calls(ProviderKind::SignatureHelp, &snapshot, move |rt, t| {
                rt.language_signature_help(&d, at, t)
            });
            for (_, v) in results {
                if let Some(v) = v.filter(|h| !h.signatures.is_empty()) {
                    return Some(v);
                }
            }
        }
        None
    }
    pub fn language_document_highlights(&self, doc: &ProviderDocument, at: Pos) -> Vec<Highlight> {
        let mut out = Vec::new();
        for (d, bounds) in self.feature_documents(doc, Some(at)) {
            let snapshot = d.clone();
            let text = ide_text::Document::new(&snapshot.text);
            let d = Arc::new(d);
            let results = self.document_calls(ProviderKind::DocumentHighlights, &snapshot, move |rt, t| {
                rt.language_document_highlights(&d, at, t)
            });
            for (p, items) in results {
                for i in items {
                    let _ = &p;
                    if valid_range_in(&text, i.range) && bounds.contains(i.range) {
                        out.push(i);
                    }
                }
            }
        }
        out
    }
    pub fn language_document_links(&self, doc: &ProviderDocument) -> Vec<DocumentLink> {
        let mut out = Vec::new();
        for (d, bounds) in self.feature_documents(doc, None) {
            let snapshot = d.clone();
            let text = ide_text::Document::new(&snapshot.text);
            let d = Arc::new(d);
            let results = self
                .document_calls(ProviderKind::DocumentLinks, &snapshot, move |rt, t| rt.language_document_links(&d, t));
            for (p, items) in results {
                for i in items {
                    let _ = &p;
                    if valid_range_in(&text, i.range) && bounds.contains(i.range) {
                        out.push(i);
                    }
                }
            }
        }
        out
    }
    pub fn language_code_lenses(&self, doc: &ProviderDocument) -> Vec<(String, CodeLens)> {
        let mut out = Vec::new();
        for (d, bounds) in self.feature_documents(doc, None) {
            let snapshot = d.clone();
            let text = ide_text::Document::new(&snapshot.text);
            let d = Arc::new(d);
            let results =
                self.document_calls(ProviderKind::CodeLenses, &snapshot, move |rt, t| rt.language_code_lenses(&d, t));
            for (p, items) in results {
                let commands: std::collections::HashSet<_> =
                    self.ui.items(super::COMMANDS, Some(p.id())).into_iter().map(|c| c.key).collect();
                for i in items {
                    if valid_range_in(&text, i.range) && bounds.contains(i.range) && commands.contains(&i.command) {
                        out.push((p.id().to_owned(), i));
                    }
                }
            }
        }
        out
    }
    pub fn language_selection_ranges(&self, doc: &ProviderDocument, at: Pos) -> Vec<Range> {
        let mut out = Vec::new();
        for (d, bounds) in self.feature_documents(doc, Some(at)) {
            let snapshot = d.clone();
            let text = ide_text::Document::new(&snapshot.text);
            let d = Arc::new(d);
            let results = self.document_calls(ProviderKind::SelectionRanges, &snapshot, move |rt, t| {
                rt.language_selection_ranges(&d, at, t)
            });
            for (p, items) in results {
                for i in items {
                    let _ = &p;
                    if valid_range_in(&text, i) && i.start <= at && at <= i.end && bounds.contains(i) {
                        out.push(i);
                    }
                }
            }
        }
        out.sort_by(|a, b| b.start.cmp(&a.start).then(a.end.cmp(&b.end)));
        out.dedup();
        let mut end = None;
        out.retain(|r| {
            let ok = end.is_none_or(|prev: Range| r.start <= prev.start && prev.end <= r.end);
            if ok {
                end = Some(*r);
            }
            ok
        });
        out
    }
    pub fn language_folding(&self, doc: &ProviderDocument) -> Vec<FoldRange> {
        let mut out = Vec::new();
        for (d, bounds) in self.feature_documents(doc, None) {
            let lines = d.text.split('\n').count() as u32;
            let snapshot = d.clone();
            let d = Arc::new(d);
            let results =
                self.document_calls(ProviderKind::Folding, &snapshot, move |rt, t| rt.language_folding(&d, t));
            for (p, items) in results {
                for i in items {
                    let _ = &p;
                    if i.start_line < i.end_line && i.end_line < lines && bounds.lines(i.start_line, i.end_line) {
                        out.push(i);
                    }
                }
            }
        }
        out
    }
    pub fn language_colors(&self, doc: &ProviderDocument) -> Vec<(String, ColorInfo)> {
        let mut out = Vec::new();
        for (d, bounds) in self.feature_documents(doc, None) {
            let snapshot = d.clone();
            let text = ide_text::Document::new(&snapshot.text);
            let d = Arc::new(d);
            let results = self.document_calls(ProviderKind::Colors, &snapshot, move |rt, t| rt.language_colors(&d, t));
            for (p, items) in results {
                for i in items {
                    if valid_range_in(&text, i.range)
                        && bounds.contains(i.range)
                        && [i.red, i.green, i.blue, i.alpha].iter().all(|c| c.is_finite() && (0.0..=1.0).contains(c))
                    {
                        out.push((p.id().to_owned(), i));
                    }
                }
            }
        }
        out
    }
    pub fn language_color_presentations(&self, id: &str, doc: &ProviderDocument, color: ColorInfo) -> Vec<String> {
        for (d, bounds) in self.feature_documents(doc, Some(color.range.start)) {
            if !bounds.contains(color.range)
                || !self.provider_plugins(ProviderKind::Colors, &d.language).iter().any(|p| p.id() == id)
            {
                continue;
            }
            let snapshot = d.clone();
            let d = Arc::new(d);
            let color = color.clone();
            let result = self.document_calls_for(ProviderKind::Colors, &snapshot, Some(id), move |rt, t| {
                rt.language_color_presentations(&d, color.clone(), t)
            });
            if let Some((_, items)) = result.into_iter().find(|(p, _)| p.id() == id) {
                return items.into_iter().take(100).collect();
            }
        }
        Vec::new()
    }
    pub fn language_document_symbols(&self, doc: &ProviderDocument) -> Vec<DocumentSymbol> {
        let mut out = Vec::new();
        for (d, bounds) in self.feature_documents(doc, None) {
            let snapshot = d.clone();
            let text = ide_text::Document::new(&snapshot.text);
            let d = Arc::new(d);
            let results = self.document_calls(ProviderKind::DocumentSymbols, &snapshot, move |rt, t| {
                rt.language_document_symbols(&d, t)
            });
            for (_, items) in results {
                let mut remap = std::collections::HashMap::new();
                for (index, mut i) in items.into_iter().enumerate() {
                    if !valid_range_in(&text, i.range)
                        || !valid_range_in(&text, i.selection_range)
                        || i.selection_range.start < i.range.start
                        || i.selection_range.end > i.range.end
                        || !bounds.contains(i.range)
                    {
                        continue;
                    }
                    i.parent = i.parent.and_then(|p| remap.get(&(p as usize)).copied());
                    remap.insert(index, out.len() as u32);
                    out.push(i);
                }
            }
        }
        out
    }
    pub fn language_implementation(&self, doc: &ProviderDocument, at: Pos) -> Vec<ide_plugin::Location> {
        let mut out = Vec::new();
        for (d, _bounds) in self.feature_documents(doc, Some(at)) {
            let snapshot = d.clone();
            let d = Arc::new(d);
            let results = self.document_calls(ProviderKind::Implementation, &snapshot, move |rt, t| {
                rt.language_implementation(&d, at, t)
            });
            for (p, items) in results {
                for i in items {
                    let _ = &p;
                    out.push(i);
                }
            }
        }
        out
    }
    pub fn language_type_definition(&self, doc: &ProviderDocument, at: Pos) -> Vec<ide_plugin::Location> {
        let mut out = Vec::new();
        for (d, _bounds) in self.feature_documents(doc, Some(at)) {
            let snapshot = d.clone();
            let d = Arc::new(d);
            let results = self.document_calls(ProviderKind::TypeDefinition, &snapshot, move |rt, t| {
                rt.language_type_definition(&d, at, t)
            });
            for (p, items) in results {
                for i in items {
                    let _ = &p;
                    out.push(i);
                }
            }
        }
        out
    }
    /// Optional API 1.14 hover actions. Only plugins declaring the
    /// `hover-actions` provider kind are asked; the released language-features
    /// export remains unchanged.
    /// `project`: the root of the project whose editor shows `doc`, the providers' invocation project.
    pub fn language_hover_actions(&self, doc: &ProviderDocument, project: Option<&Path>) -> Vec<(String, HoverAction)> {
        let project = project.map(Path::to_path_buf);
        let mut out = Vec::new();
        for (d, _bounds) in self.feature_documents(doc, None) {
            let snapshot = d.clone();
            let text = ide_text::Document::new(&snapshot.text);
            let d = Arc::new(d);
            let project = project.clone();
            let results = self.document_calls(ProviderKind::HoverActions, &snapshot, move |rt, t| {
                rt.language_hover_actions(&d, project.as_deref(), t)
            });
            for (p, items) in results {
                let commands: std::collections::HashSet<_> =
                    self.ui.items(super::COMMANDS, Some(p.id())).into_iter().map(|c| c.key).collect();
                for i in items {
                    let lines = text.line_count();
                    let anchor_ok = i.line < lines;
                    let range_ok = i.start_line <= i.end_line && i.end_line < lines;
                    let contains_anchor = i.start_line <= i.line && i.line <= i.end_line;
                    if anchor_ok && range_ok && contains_anchor && commands.contains(&i.command) {
                        out.push((p.id().to_owned(), i));
                    }
                }
            }
        }
        out
    }

    /// `project`: the root of the project whose editor shows `doc`, the providers' invocation project.
    /// Also the ids of the plugins too late to answer: they gave no answer, not "no actions".
    pub fn language_gutter_actions(
        &self,
        doc: &ProviderDocument,
        project: Option<&Path>,
    ) -> (Vec<(String, GutterAction)>, Vec<String>) {
        let project = project.map(Path::to_path_buf);
        let mut out = Vec::new();
        let mut late = Vec::new();
        for (d, bounds) in self.feature_documents(doc, None) {
            let lines = d.text.split('\n').count() as u32;
            let snapshot = d.clone();
            let d = Arc::new(d);
            let project = project.clone();
            let (results, cut) = self.document_calls_late(ProviderKind::GutterActions, &snapshot, move |rt, t| {
                rt.language_gutter_actions(&d, project.as_deref(), t)
            });
            for id in cut {
                if !late.contains(&id) {
                    late.push(id);
                }
            }
            for (p, items) in results {
                let commands: std::collections::HashSet<_> =
                    self.ui.items(super::COMMANDS, Some(p.id())).into_iter().map(|c| c.key).collect();
                for i in items {
                    if i.line < lines && bounds.lines(i.line, i.line) && commands.contains(&i.command) {
                        out.push((p.id().to_owned(), i));
                    }
                }
            }
        }
        (out, late)
    }
}

impl PluginHost {
    pub(crate) fn run_language_command(
        &self,
        plugin: &str,
        command: &str,
        argument: Option<&str>,
        invocation: ide_plugin::Invocation,
    ) -> IdeResult<()> {
        if !self.ui.items(super::COMMANDS, Some(plugin)).iter().any(|c| c.key == command) {
            return Err(ide_core::IdeError::not_found("The plugin did not declare this command"));
        }
        self.run_command(plugin, command, argument, invocation).map(|_| ())
    }
}

impl PluginHost {
    /// The plugin command that runs `command`, which one of the language servers
    /// `servers` handed to the client (`[[contributes.serverCommands]]`): the plugin
    /// and its command id. A plugin counts while it holds `lsp:<server>`; when several
    /// claim the same server and command, the first one loaded keeps it.
    pub(crate) fn server_command(&self, servers: &[String], command: &str) -> Option<(String, String)> {
        let mut claims = self.ui.items(super::ui_points::SERVER_COMMANDS, None).into_iter().filter_map(|item| {
            let decl: super::ui_points::ServerCommandDecl = serde_json::from_value(item.decl).ok()?;
            let claimed = decl.command == command && servers.contains(&decl.server);
            let grant = ide_extension::Capability::Lsp(decl.server.clone());
            let granted = claimed
                && self.get(&item.plugin_id).is_ok_and(|p| p.meta.lock().granted.iter().any(|g| g.covers(&grant)));
            granted.then_some((item.plugin_id, decl.server, decl.run))
        });
        let (plugin, server, run) = claims.next()?;
        for (other, _, _) in claims.filter(|(other, s, _)| *other != plugin && *s == server) {
            static LOGGED: parking_lot::Mutex<std::collections::BTreeSet<(String, String, String)>> =
                parking_lot::Mutex::new(std::collections::BTreeSet::new());
            if LOGGED.lock().insert((other.clone(), server.clone(), command.to_owned())) {
                tracing::warn!(
                    "plugins {plugin} and {other} both claim command `{command}` of language server {server}; \
                     {plugin} was loaded first and keeps it"
                );
            }
        }
        Some((plugin, run))
    }
}

pub(crate) fn signature_help(h: SignatureHelp) -> ide_lsp::types::SignatureHelp {
    let signatures: Vec<_> = h
        .signatures
        .into_iter()
        .take(100)
        .map(|s| {
            let len = s.label.encode_utf16().count() as u32;
            let parameters = s
                .parameters
                .into_iter()
                .take(100)
                .map(|p| match p.label {
                    ParameterLabel::Offsets((a, b)) => (a.min(len), b.max(a).min(len)),
                    ParameterLabel::Text(t) => s
                        .label
                        .find(&t)
                        .map(|a| {
                            let start = s.label[..a].encode_utf16().count() as u32;
                            (start, start + t.encode_utf16().count() as u32)
                        })
                        .unwrap_or((0, 0)),
                })
                .collect();
            ide_lsp::types::Signature {
                label: s.label,
                documentation: s.documentation.map(|value| ide_lsp::types::Markup { kind: "markdown".into(), value }),
                parameters,
            }
        })
        .collect();
    let active_signature = h.active_signature.min(signatures.len().saturating_sub(1) as u32);
    let active_parameter =
        h.active_parameter
            .min(signatures.get(active_signature as usize).map(|s| s.parameters.len().saturating_sub(1)).unwrap_or(0)
                as u32);
    ide_lsp::types::SignatureHelp { signatures, active_signature, active_parameter }
}

pub(crate) fn outline(items: Vec<DocumentSymbol>) -> Vec<ide_core::OutlineItem> {
    // A parent must precede its child, ruling out cycles and unbounded recursion.
    let mut depths = vec![0usize; items.len()];
    let mut parents = vec![None; items.len()];
    for (idx, item) in items.iter().enumerate() {
        if let Some(parent) = item.parent.map(|p| p as usize).filter(|p| {
            *p < idx
                && depths[*p] < 63
                && items[*p].range.start <= item.range.start
                && item.range.end <= items[*p].range.end
        }) {
            parents[idx] = Some(parent);
            depths[idx] = depths[parent] + 1;
        }
    }
    let mut nodes: Vec<_> = items
        .into_iter()
        .map(|i| {
            Some(ide_core::OutlineItem {
                name: i.name,
                detail: Some(i.detail).filter(|s| !s.is_empty()),
                kind: serde_json::from_value(serde_json::Value::String(symbol_kind_name(&i.kind)))
                    .unwrap_or(ide_core::SymbolKind::Unknown),
                range: i.range,
                selection_range: i.selection_range,
                children: vec![],
                visibility: None,
                implements: None,
                self_type: None,
            })
        })
        .collect();
    let mut roots = Vec::new();
    for idx in (0..nodes.len()).rev() {
        let mut node = nodes[idx].take().expect("once");
        node.children.reverse();
        if let Some(parent) = parents[idx] {
            nodes[parent].as_mut().expect("parent precedes child").children.push(node);
        } else {
            roots.push(node);
        }
    }
    roots.reverse();
    roots
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct FormatterChoice {
    pub id: String,
    pub name: String,
    pub languages: Vec<String>,
    #[serde(default)]
    pub markdown_code_fences: bool,
}

pub(crate) struct MarkdownFenceSettings {
    pub respect_tags: bool,
    pub space_in_keyword_argument: bool,
    pub space_in_named_parameter: bool,
}

impl PluginHost {
    /// A Markdown formatter opts in by declaring a boolean `formatMarkdownCodeFences`
    /// setting. An undeclared key in project settings must not opt in an unrelated provider.
    pub(crate) fn markdown_fence_settings(
        &self,
        id: &str,
        settings: &ide_core::settings::Settings,
    ) -> Option<MarkdownFenceSettings> {
        if !self.providers.plugins_for(ProviderKind::Formatting, "markdown").iter().any(|p| p == id) {
            return None;
        }
        let declarations = self.ui.items(super::ui_points::SETTINGS, Some(id));
        let properties = declarations.iter().find_map(|i| i.decl.get("properties")?.as_array())?;
        let boolean = |key: &str| {
            let property = properties.iter().find(|p| p["key"] == key && p["type"] == "boolean")?;
            settings
                .plugins
                .get(id)
                .and_then(|p| p.get(key))
                .and_then(serde_json::Value::as_bool)
                .or_else(|| property["default"].as_bool())
        };
        boolean("formatMarkdownCodeFences")?.then(|| MarkdownFenceSettings {
            respect_tags: boolean("respectFormatterTags").unwrap_or(true),
            space_in_keyword_argument: boolean("pythonSpaceAroundEqInKeywordArgument").unwrap_or(false),
            space_in_named_parameter: boolean("pythonSpaceAroundEqInNamedParameter").unwrap_or(false),
        })
    }

    pub fn formatter_choices(&self, settings: &ide_core::settings::Settings) -> Vec<FormatterChoice> {
        let mut out = std::collections::BTreeMap::<String, FormatterChoice>::new();
        for (id, languages) in self.providers.formatter_declarations() {
            let Ok(p) = self.get(&id) else {
                continue;
            };
            if !matches!(p.meta.lock().status, super::PluginStatus::Active | super::PluginStatus::Inactive) {
                continue;
            }
            out.entry(id.clone())
                .or_insert_with(|| FormatterChoice {
                    id,
                    name: p.pkg.manifest.name.clone(),
                    languages: vec![],
                    markdown_code_fences: false,
                })
                .languages
                .extend(languages);
        }
        out.into_values()
            .map(|mut c| {
                c.languages.sort();
                c.languages.dedup();
                c.markdown_code_fences = self.markdown_fence_settings(&c.id, settings).is_some();
                c
            })
            .collect()
    }
}

fn symbol_kind_name(kind: &str) -> String {
    let mut parts = kind.split('-');
    let mut out = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let mut chars = part.chars();
        if let Some(c) = chars.next() {
            out.extend(c.to_uppercase());
            out.extend(chars);
        }
    }
    out
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn outline_uses_parent_order_containment_and_string_kinds() {
        let range = Range::new(Pos::new(0, 0), Pos::new(0, 10));
        let item = |name: &str, parent| DocumentSymbol {
            name: name.into(),
            detail: String::new(),
            kind: "enum-member".into(),
            range,
            selection_range: range,
            parent,
        };
        let out =
            outline(vec![item("root", None), item("child", Some(0)), item("future", Some(3)), item("other", Some(2))]);
        assert_eq!(out[0].children[0].kind, ide_core::SymbolKind::EnumMember);
        assert_eq!(out[1].name, "future");
        assert_eq!(out[1].children[0].name, "other");
    }
}
