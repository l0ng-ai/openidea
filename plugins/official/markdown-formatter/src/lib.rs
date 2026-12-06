//! Standalone Markdown formatting provider.
mod format;
mod list_markers;
mod tables;

use openidea_plugin::language_features::{Document, FormatOptions, LanguageFeatures};
use openidea_plugin::{Error, Invocation, Plugin, Range, TextEdit, host, register_plugin, text};
use similar::{Algorithm, TextDiff};

fn blank_lines(key: &str) -> usize {
    host::setting(key).and_then(|value| value.parse::<usize>().ok()).map_or(1, |value| value.min(20))
}

fn blank_line_spacing(insert: &str, keep: &str) -> format::BlankLineSpacing {
    format::BlankLineSpacing { insert: blank_lines(insert), keep: blank_lines(keep) }
}

#[derive(Default)]
pub struct MarkdownFormatter;

impl Plugin for MarkdownFormatter {
    fn run_command(&mut self, _: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        Ok(None)
    }
}
impl LanguageFeatures for MarkdownFormatter {
    fn format(
        &mut self,
        doc: &Document,
        selection: Option<Range>,
        options: FormatOptions,
    ) -> Result<Vec<TextEdit>, Error> {
        if doc.language != "markdown" || selection.is_some_and(|range| range.is_empty()) {
            return Ok(Vec::new());
        }
        // Offsets and block rules use LF or CRLF. Raw snapshots may still use
        // legacy CR, whose line boundaries differ from the editor's positions.
        if doc.text.bytes().zip(doc.text.bytes().skip(1).chain([0])).any(|(c, next)| c == b'\r' && next != b'\n') {
            return Ok(Vec::new());
        }
        let tables = if host::setting_bool("formatTables").unwrap_or(true) {
            let mode = match host::setting_string("tableStyle").as_deref() {
                Some("compact") => tables::TableStyle::Compact,
                Some("tight") => tables::TableStyle::Tight,
                _ => tables::TableStyle::Aligned,
            };
            Some(mode)
        } else {
            None
        };
        let markers = list_markers::Markers {
            bullet: match host::setting_string("unorderedListMarker").as_deref() {
                Some("asterisk") => Some(b'*'),
                Some("dash") => Some(b'-'),
                Some("plus") => Some(b'+'),
                _ => None,
            },
            delimiter: match host::setting_string("orderedListMarker").as_deref() {
                Some("dot") => Some(b'.'),
                Some("parenthesis") => Some(b')'),
                _ => None,
            },
        };
        let style = format::Style {
            indent: options.tab_size.clamp(1, 16) as usize,
            margin: host::setting("@openidea/format/right-margin")
                .and_then(|width| width.parse::<u32>().ok())
                .filter(|&width| width > 0)
                .map(|width| width as usize),
            markers,
            blank_lines: format::BlankLines {
                heading: blank_line_spacing("blankLinesAroundHeading", "keepBlankLinesAroundHeading"),
                block: blank_line_spacing("blankLinesAroundBlock", "keepBlankLinesAroundBlock"),
                paragraph: blank_line_spacing("blankLinesBetweenParagraphs", "keepBlankLinesBetweenParagraphs"),
            },

            wrap_text: host::setting_bool("wrapText").unwrap_or(true),
            wrap_blockquotes: host::setting_bool("wrapBlockquotes").unwrap_or(true),
            keep_line_breaks: host::setting_bool("keepLineBreaks").unwrap_or(true),
            fixed_sublist_indent: host::setting_bool("useFixedSublistIndent").unwrap_or(true),
            space_between_words: host::setting_bool("spaceBetweenWords").unwrap_or(true),
            space_after_heading_marker: host::setting_bool("spaceAfterHeadingMarker").unwrap_or(true),
            space_after_list_marker: host::setting_bool("spaceAfterListMarker").unwrap_or(true),
            space_after_quote_marker: host::setting_bool("spaceAfterQuoteMarker").unwrap_or(true),
            insert_quote_arrows: host::setting_bool("insertQuoteArrows").unwrap_or(true),
        };
        Ok(format_selection_or_document(&doc.text, style, tables, selection))
    }
}
register_plugin!(MarkdownFormatter, language_features);

fn postprocess(
    source: &str,
    markers: list_markers::Markers,
    tables: Option<tables::TableStyle>,
    selection: Option<std::ops::Range<usize>>,
) -> String {
    let marked = list_markers::rewrite(source, markers, selection.as_ref());
    match tables {
        Some(mode) => tables::format_tables_in_range(&marked, mode, selection),
        None => marked.into_owned(),
    }
}

fn format_selection_or_document(
    source: &str,
    style: format::Style,
    tables: Option<tables::TableStyle>,
    selection: Option<Range>,
) -> Vec<TextEdit> {
    let Some(selection) = selection else {
        let formatted = postprocess(&format::format(source, style, None), style.markers, tables, None);
        return text_edits(source, &formatted, None);
    };
    let (Some(start), Some(end)) = (text::offset(source, selection.start), text::offset(source, selection.end)) else {
        return Vec::new();
    };
    if start >= end {
        return Vec::new();
    }
    let std::ops::Range { start, mut end } =
        if style.space_after_heading_marker { format::expand_atomic_spacing(source, start..end) } else { start..end };
    let selection = Range::new(text::position(source, start), text::position(source, end));

    // Apply selected spacing edits first, then run each postprocessor over the
    // updated range. These can edit complete lists or tables that it touches.
    let formatted = format::format(source, style, Some(start..end));
    let edits = text_edits(source, &formatted, Some(selection));
    if tables.is_none() && !style.markers.enabled() {
        return edits;
    }
    let mut intermediate = source.to_owned();
    for edit in edits.iter().rev() {
        let (Some(from), Some(to)) = (text::offset(source, edit.range.start), text::offset(source, edit.range.end))
        else {
            return edits;
        };
        intermediate.replace_range(from..to, &edit.text);
        end = end - (to - from) + edit.text.len();
    }
    let postprocessed = postprocess(&intermediate, style.markers, tables, Some(start..end));
    if postprocessed == intermediate { edits } else { text_edits(source, &postprocessed, None) }
}

fn line_offsets(value: &str) -> Vec<usize> {
    std::iter::once(0)
        .chain(value.match_indices('\n').map(|(i, _)| i + 1))
        .chain((!value.ends_with('\n') && !value.is_empty()).then_some(value.len()))
        .collect()
}

fn common_start(old: &str, new: &str) -> usize {
    old.chars().zip(new.chars()).take_while(|(a, b)| a == b).map(|(c, _)| c.len_utf8()).sum()
}

fn text_edits(old: &str, new: &str, selection: Option<Range>) -> Vec<TextEdit> {
    if old == new {
        return Vec::new();
    }
    let before = line_offsets(old);
    let after = line_offsets(new);
    // Patience keeps separate changes away from unmodified context and avoids
    // writing the whole document for a selected formatting range.
    let diff = TextDiff::configure().algorithm(Algorithm::Patience).diff_lines(old, new);
    let mut edits = Vec::new();
    for op in diff.ops() {
        if op.tag() == similar::DiffTag::Equal {
            continue;
        }
        let from = op.old_range();
        let to = op.new_range();
        let a = &old[before[from.start]..before[from.end]];
        let b = &new[after[to.start]..after[to.end]];
        // A selected line can share a diff hunk with unselected neighbors.
        // Split equal-line-count hunks before testing edit containment.
        if from.len() == to.len() && (from.len() == 1 || selection.is_some()) {
            for (i, j) in from.zip(to) {
                let a = &old[before[i]..before[i + 1]];
                let b = &new[after[j]..after[j + 1]];
                let chars = TextDiff::configure().algorithm(Algorithm::Myers).diff_chars(a, b);
                let a_offsets: Vec<_> = a.char_indices().map(|(i, _)| i).chain([a.len()]).collect();
                let b_offsets: Vec<_> = b.char_indices().map(|(i, _)| i).chain([b.len()]).collect();
                for change in chars.ops().iter().filter(|op| op.tag() != similar::DiffTag::Equal) {
                    let from = change.old_range();
                    let to = change.new_range();
                    push_edit(
                        &mut edits,
                        old,
                        before[i] + a_offsets[from.start],
                        before[i] + a_offsets[from.end],
                        &b[b_offsets[to.start]..b_offsets[to.end]],
                        selection,
                    );
                }
            }
        } else {
            let first = common_start(a, b);
            let tail: usize = a[first..]
                .chars()
                .rev()
                .zip(b[first..].chars().rev())
                .take_while(|(x, y)| x == y)
                .map(|(c, _)| c.len_utf8())
                .sum();
            push_edit(
                &mut edits,
                old,
                before[from.start] + first,
                before[from.end] - tail,
                &b[first..b.len() - tail],
                selection,
            );
        }
    }
    edits
}

fn push_edit(edits: &mut Vec<TextEdit>, old: &str, start: usize, end: usize, value: &str, selection: Option<Range>) {
    let range = Range::new(text::position(old, start), text::position(old, end));
    if selection.is_none_or(|selected| selected.start <= range.start && range.end <= selected.end) {
        edits.push(TextEdit { range, text: value.to_owned() });
    }
}
