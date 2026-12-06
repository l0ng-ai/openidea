//! Source-preserving Markdown formatting. Use parser ranges, not an HTML round trip.
use std::{collections::HashSet, ops::Range};

use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};

#[derive(Clone, Copy)]
pub(crate) struct Style {
    pub(crate) indent: usize,
    pub(crate) margin: Option<usize>,
    pub(crate) markers: crate::list_markers::Markers,
    pub(crate) blank_lines: BlankLines,

    pub(crate) wrap_text: bool,
    pub(crate) wrap_blockquotes: bool,
    pub(crate) keep_line_breaks: bool,
    pub(crate) fixed_sublist_indent: bool,
    pub(crate) space_between_words: bool,
    pub(crate) space_after_heading_marker: bool,
    pub(crate) space_after_list_marker: bool,
    pub(crate) space_after_quote_marker: bool,
    pub(crate) insert_quote_arrows: bool,
}

#[derive(Clone, Copy)]
pub(crate) struct BlankLines {
    pub(crate) heading: BlankLineSpacing,
    pub(crate) block: BlankLineSpacing,
    pub(crate) paragraph: BlankLineSpacing,
}

#[derive(Clone, Copy)]
pub(crate) struct BlankLineSpacing {
    pub(crate) insert: usize,
    pub(crate) keep: usize,
}

impl BlankLineSpacing {
    fn line_feeds(self, existing: usize) -> usize {
        existing.clamp(self.insert + 1, self.insert.max(self.keep) + 1)
    }
}

#[derive(Debug)]
pub(crate) struct Replacement {
    pub(crate) range: Range<usize>,
    pub(crate) text: String,
}

pub(crate) fn apply(source: &str, mut changes: Vec<Replacement>) -> String {
    changes.sort_by_key(|edit| (edit.range.start, edit.range.end));
    let mut out = String::with_capacity(source.len());
    let mut end = 0;
    for edit in changes {
        if edit.range.start >= end {
            out.push_str(&source[end..edit.range.start]);
            out.push_str(&edit.text);
            end = edit.range.end;
        }
    }
    out.push_str(&source[end..]);
    out
}

pub(crate) fn line_start(source: &str, at: usize) -> usize {
    source[..at].rfind('\n').map_or(0, |i| i + 1)
}

fn horizontal(c: char) -> bool {
    c == ' ' || c == '\t'
}

fn end_of_word(s: &str) -> usize {
    s.find(horizontal).unwrap_or(s.len())
}

pub(crate) fn parser(source: &str) -> impl Iterator<Item = (Event<'_>, Range<usize>)> {
    Parser::new_ext(
        source,
        Options::ENABLE_TABLES
            | Options::ENABLE_TASKLISTS
            | Options::ENABLE_STRIKETHROUGH
            | Options::ENABLE_FOOTNOTES
            | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS
            | Options::ENABLE_PLUSES_DELIMITED_METADATA_BLOCKS,
    )
    .into_offset_iter()
}

fn marker(word: &str) -> bool {
    matches!(word, "*" | "+" | "-")
        || word
            .strip_suffix(['.', ')'])
            .is_some_and(|number| !number.is_empty() && number.len() <= 9 && number.bytes().all(|b| b.is_ascii_digit()))
}

fn quote_end(prefix: &str) -> usize {
    let bytes = prefix.as_bytes();
    let mut at = 0;
    let mut end = 0;
    loop {
        while bytes.get(at).is_some_and(|b| matches!(b, b' ' | b'\t')) {
            at += 1;
        }
        if bytes.get(at) != Some(&b'>') {
            return end;
        }
        end = at + 1 + usize::from(bytes.get(at + 1) == Some(&b' '));
        at = end;
    }
}

fn put(changes: &mut Vec<Replacement>, source: &str, range: Range<usize>, text: String) {
    if source[range.clone()] != text {
        changes.push(Replacement { range, text });
    }
}

fn items_with_table_children(source: &str) -> HashSet<usize> {
    let mut ancestors = Vec::new();
    let mut items = HashSet::new();
    for (event, range) in parser(source) {
        match event {
            Event::Start(tag) => {
                if matches!(tag, Tag::Table(_))
                    && let Some(Some(item)) = ancestors.last()
                {
                    items.insert(*item);
                }
                ancestors.push(matches!(tag, Tag::Item).then_some(range.start));
            }
            Event::End(_) => {
                ancestors.pop();
            }
            _ => {}
        }
    }
    items
}

fn clear_blank_list_gaps(source: &str, mut before: usize, changes: &mut Vec<Replacement>) {
    while before > 0 {
        let line = line_start(source, before - 1);
        let gap = source[line..before].trim_end_matches(['\r', '\n']);
        if !gap.chars().all(horizontal) {
            break;
        }
        put(changes, source, line..line + gap.len(), String::new());
        before = line;
    }
}

fn align_quote_lines(source: &str, range: Range<usize>, column: usize, changes: &mut Vec<Replacement>) {
    let mut offset = line_start(source, range.start);
    for physical in source[offset..range.end].split_inclusive('\n') {
        let line = physical.trim_start_matches(horizontal);
        if line.starts_with('>') {
            let indent = physical.len() - line.len();
            put(changes, source, offset..offset + indent, " ".repeat(column));
        }
        offset += physical.len();
    }
}

fn atx_gap(source: &str, range: Range<usize>) -> Option<Range<usize>> {
    let line = source[range.clone()].split(['\n', '\r']).next()?;
    let hashes = line.bytes().take_while(|b| *b == b'#').count();
    let rest = &line[hashes..];
    let gap = rest.len() - rest.trim_start_matches(horizontal).len();
    (hashes > 0 && gap > 0).then_some(range.start + hashes..range.start + hashes + gap)
}

pub(crate) fn expand_atomic_spacing(source: &str, mut selected: Range<usize>) -> Range<usize> {
    for (event, range) in parser(source) {
        if matches!(event, Event::Start(Tag::Heading { .. }))
            && let Some(gap) = atx_gap(source, range)
            && selected.start < gap.end
            && gap.start < selected.end
        {
            // The formatter's spacing node is atomic even when only part is selected.
            selected.start = selected.start.min(gap.start);
            selected.end = selected.end.max(gap.end);
        }
    }
    selected
}

struct ItemIndent {
    lines: Range<usize>,
    quote_depth: usize,
    original: usize,
    desired: usize,
}

fn indent_item_continuations(
    source: &str,
    items: &[ItemIndent],
    code_blocks: &[(Range<usize>, usize)],
    changes: &mut Vec<Replacement>,
) {
    let mut pending = items.iter().peekable();
    let mut code = code_blocks.iter().peekable();
    let mut parents: Vec<&ItemIndent> = Vec::new();
    let mut offset = 0;
    for physical in source.split_inclusive('\n') {
        while code.peek().is_some_and(|(range, _)| range.end <= offset) {
            code.next();
        }
        while parents.last().is_some_and(|item| item.lines.end <= offset) {
            parents.pop();
        }
        while pending.peek().is_some_and(|item| item.lines.start == offset) {
            parents.push(pending.next().unwrap());
        }
        if let Some(item) = parents
            .last()
            .filter(|item| item.lines.start != offset && item.original != item.desired && !physical.trim().is_empty())
        {
            // Move only the current item's prefix. Any further indentation, such
            // as whitespace inside a code block, is relative to that prefix.
            let mut prefix = 0;
            for _ in 0..item.quote_depth {
                let part = &physical[prefix..];
                let after = part.trim_start_matches(horizontal);
                let Some(tail) = after.strip_prefix('>') else { break };
                prefix += part.len() - tail.len() + usize::from(tail.starts_with(' '));
            }
            let tail = &physical[prefix..];
            // Block quote markers already use the owning item's computed column,
            // but a literal > inside a code block never does.
            let literal =
                code.peek().is_some_and(|(range, depth)| range.contains(&offset) && *depth == item.quote_depth);
            if !tail.trim().is_empty()
                && (literal || !tail.trim_start_matches(horizontal).starts_with('>'))
                && tail.as_bytes().get(..item.original).is_some_and(|bytes| bytes.iter().all(|b| *b == b' '))
            {
                put(changes, source, offset + prefix..offset + prefix + item.original, " ".repeat(item.desired));
            }
        }
        offset += physical.len();
    }
}

/// Normalize spacing and indentation using the parsed block structure.
fn structure(source: &str, style: Style, selection: Option<Range<usize>>) -> String {
    let mut changes = Vec::new();
    let table_parents = if style.fixed_sublist_indent { items_with_table_children(source) } else { HashSet::new() };
    let mut items: Vec<Option<(usize, usize, usize, bool)>> = Vec::new();
    let mut item_indents = Vec::new();
    let mut code_blocks = Vec::new();
    let mut depth = 0;
    let mut quote_depth = 0;
    let mut previous_end: Option<(usize, Option<TagEnd>, bool)> = None;
    for (event, range) in parser(source) {
        match &event {
            Event::Start(_) | Event::Rule if depth == 0 => {
                let begin = line_start(source, range.start);
                let kind = match &event {
                    Event::Start(tag) => Some(tag.to_end()),
                    _ => None,
                };
                let setext = matches!(kind, Some(TagEnd::Heading(_))) && !source[range.start..].starts_with('#');
                if let Some((end, previous_kind, previous_setext)) = previous_end {
                    let trim = source[..end].trim_end_matches(['\r', '\n', ' ', '\t']).len();
                    // Blank lines are only replaced between top-level parsed blocks.
                    if trim <= begin
                        && source[trim..begin].contains('\n')
                        && source[trim..begin].chars().all(char::is_whitespace)
                    {
                        let retain =
                            if previous_kind != Some(TagEnd::Paragraph) && source[trim..begin].starts_with("  ") {
                                // Whitespace at the end of a non-paragraph block may be content.
                                source[trim..begin].find('\n').map_or(trim, |i| trim + i)
                            } else {
                                trim
                            };
                        if retain <= begin {
                            let gap = &source[retain..begin];
                            let eol = if gap.contains("\r\n") { "\r\n" } else { "\n" };

                            let breaks = gap.bytes().filter(|&b| b == b'\n').count();
                            let heading = (matches!(kind, Some(TagEnd::Heading(_))) && !setext)
                                || (matches!(previous_kind, Some(TagEnd::Heading(_))) && !previous_setext);
                            let block = [previous_kind, kind]
                                .iter()
                                .any(|k| matches!(k, Some(TagEnd::CodeBlock | TagEnd::List(_) | TagEnd::Table)));
                            let quote = [previous_kind, kind].iter().any(|k| matches!(k, Some(TagEnd::BlockQuote(_))));
                            let lines = if let (Some(TagEnd::List(before)), Some(TagEnd::List(after))) =
                                (previous_kind, kind)
                            {
                                let minimum = style.blank_lines.block.keep + 1;
                                if before == after && style.markers.for_list(before).is_some() {
                                    // Forced markers can merge adjacent lists; adding a blank line
                                    // to a tight list would change its rendered structure.
                                    breaks.min(minimum)
                                } else {
                                    breaks.clamp(minimum, minimum.max(3))
                                }
                            } else if block {
                                style.blank_lines.block.line_feeds(breaks)
                            } else if heading {
                                style.blank_lines.heading.line_feeds(breaks)
                            } else if quote || setext || (kind == Some(TagEnd::Paragraph) && previous_setext) {
                                breaks
                            } else if (previous_kind, kind) == (Some(TagEnd::Paragraph), Some(TagEnd::Paragraph)) {
                                style.blank_lines.paragraph.line_feeds(breaks)
                            } else {
                                2
                            };
                            put(&mut changes, source, retain..begin, eol.repeat(lines));
                        }
                    }
                }
                previous_end = Some((range.end, kind, setext));
            }
            _ => {}
        }
        match event {
            Event::Start(tag) => {
                depth += 1;
                match tag {
                    Tag::Table(_) if depth == 1 => crate::tables::normalize_layout(source, range, &mut changes),
                    Tag::CodeBlock(_) => code_blocks.push((range, quote_depth)),
                    Tag::BlockQuote(_) => {
                        if quote_depth == 0 {
                            let column = items.last().and_then(|item| *item).map_or_else(
                                || range.start - line_start(source, range.start),
                                |(_, content, container, _)| container + content,
                            );
                            align_quote_lines(source, range, column, &mut changes);
                        }
                        quote_depth += 1;
                    }
                    Tag::Paragraph if depth == 1 => {
                        let begin = line_start(source, range.start);
                        if source[begin..range.start].chars().all(horizontal) {
                            put(&mut changes, source, begin..range.start, String::new());
                        }
                    }
                    Tag::Heading { .. } if style.space_after_heading_marker => {
                        if let Some(gap) = atx_gap(source, range) {
                            put(&mut changes, source, gap, " ".to_owned());
                        }
                    }
                    Tag::Item => {
                        let begin = line_start(source, range.start);
                        clear_blank_list_gaps(source, begin, &mut changes);
                        let line = source[range.start..range.end].split(['\n', '\r']).next().unwrap_or_default();
                        let line = line.trim_start_matches(horizontal);
                        let token_start = range.start
                            + (source[range.start..].len()
                                - source[range.start..].trim_start_matches(horizontal).len());
                        let marker_len = end_of_word(line);
                        let container = begin + quote_end(&source[begin..token_start]);
                        let token_end = token_start + marker_len;
                        let unparsed_indent = &source[container..token_start];
                        let candidate = marker(&line[..marker_len]) && unparsed_indent.chars().all(horizontal);
                        let mut indent =
                            ItemIndent { lines: begin..range.end, quote_depth: 0, original: 0, desired: 0 };
                        let item = candidate.then(|| {
                            let mut desired = items.last().and_then(|item| *item).map_or(
                                if container == begin { 0 } else { token_start - container },
                                |(parent, content, parent_container, fixed)| {
                                    if parent_container == container - begin {
                                        if fixed { (parent + style.indent).max(content) } else { content }
                                    } else {
                                        token_start - container
                                    }
                                },
                            );
                            let original_gap =
                                line[marker_len..].len() - line[marker_len..].trim_start_matches(horizontal).len();
                            let end =
                                range.start + source[range.clone()].trim_end_matches(['\r', '\n', ' ', '\t']).len();
                            // Do not move a marker without the continuation lines
                            // that keep its contents attached to the item.
                            let includes_item = selection.as_ref().is_none_or(|selected| {
                                !source[range.start..end].contains('\n')
                                    || selected.start <= container && end <= selected.end
                            });
                            if !includes_item {
                                desired = token_start - container;
                            }
                            // Five or more spaces introduce an indented code block inside the item.
                            let normalize_gap = includes_item && style.space_after_list_marker && original_gap <= 4;
                            let gap =
                                if normalize_gap { usize::from(!line[marker_len..].is_empty()) } else { original_gap };
                            put(&mut changes, source, container..token_start, " ".repeat(desired));
                            if normalize_gap {
                                put(&mut changes, source, token_end..token_end + original_gap, " ".repeat(gap));
                            }
                            let structural_gap = |n: usize| if (1..=4).contains(&n) { n } else { 1 };
                            indent.quote_depth = source[begin..container].bytes().filter(|&b| b == b'>').count();
                            indent.original = token_end - container + structural_gap(original_gap);
                            indent.desired = desired + marker_len + structural_gap(gap);
                            (
                                desired,
                                desired + marker_len + gap,
                                container - begin,
                                style.fixed_sublist_indent && !table_parents.contains(&range.start),
                            )
                        });
                        item_indents.push(indent);
                        items.push(item);
                    }
                    _ => {}
                }
            }
            Event::End(tag) => {
                depth -= 1;
                if tag == TagEnd::Item {
                    items.pop();
                }
                if matches!(tag, TagEnd::BlockQuote(_)) {
                    quote_depth -= 1;
                }
            }
            _ => {}
        }
    }
    indent_item_continuations(source, &item_indents, &code_blocks, &mut changes);
    apply(source, changes)
}

fn prose_word_ranges(
    line: &str,
    start: usize,
    protected: &[Range<usize>],
    emphasis_ends: &[usize],
) -> Vec<Range<usize>> {
    let mut words = Vec::new();
    let mut word = None;
    let mut safe = protected.iter().peekable();
    let mut cuts = emphasis_ends.iter().copied().peekable();
    for (index, ch) in line.char_indices() {
        let at = start + index;
        while safe.peek().is_some_and(|range| range.end <= at) {
            safe.next();
        }
        while cuts.peek().is_some_and(|end| *end < at) {
            cuts.next();
        }
        if cuts.peek() == Some(&at)
            && ch.is_alphanumeric()
            && !safe.peek().is_some_and(|range| range.contains(&at))
            && let Some(begin) = word.take()
        {
            words.push(begin..at);
        }
        if horizontal(ch) && !safe.peek().is_some_and(|range| range.contains(&at)) {
            if let Some(begin) = word.take() {
                words.push(begin..at);
            }
        } else {
            word.get_or_insert(at);
        }
    }
    if let Some(begin) = word {
        words.push(begin..start + line.len());
    }
    words
}

fn admonition_title(line: &str) -> bool {
    let mut parts = line.split_ascii_whitespace();
    matches!(parts.next(), Some("!!!" | "???" | "???+"))
        && parts.next().is_some_and(|kind| {
            kind.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                && kind.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        })
}

fn paragraph(
    source: &str,
    range: Range<usize>,
    list_item_start: Option<usize>,
    atoms: &[(Range<usize>, bool)],
    emphasis_ends: &[usize],
    style: Style,
    changes: &mut Vec<Replacement>,
) {
    let slice_start = atoms.partition_point(|(span, _)| span.start < range.start);
    let slice_end = atoms.partition_point(|(span, _)| span.start < range.end);
    let atoms = &atoms[slice_start..slice_end];
    let protected: Vec<_> = atoms.iter().map(|(span, _)| span.clone()).collect();
    let raw = &source[range.clone()];
    let begin = line_start(source, range.start);
    let base_column = range.start - begin;
    let list_marker = list_item_start.and_then(|start| list_marker_on_line(source, start, range.start));
    let continuation_column = list_marker.as_ref().map_or(base_column, |m| m.content - begin);
    // Parent container markers are not part of the parsed prose. Keep their source intact.
    let container = &source[begin..range.start];
    let quote_at = container.find('>');
    let is_quote = quote_at.is_some();
    let quote_inside_list = quote_at.is_some_and(|at| !container[..at].chars().all(horizontal));
    let quote_prefix = &container[..quote_end(container)];
    let marker_width = quote_prefix.find('>').map_or(0, |first| quote_prefix.len() - first);
    let continuation_indent = if quote_inside_list {
        quote_at.unwrap_or(continuation_column)
    } else {
        continuation_column.saturating_sub(marker_width)
    };
    let continuation = if style.insert_quote_arrows && !quote_inside_list {
        format!("{quote_prefix}{}", " ".repeat(continuation_column.saturating_sub(quote_prefix.len())))
    } else {
        " ".repeat(continuation_indent)
    };

    let mut offset = range.start;
    let mut in_admonition = false;
    let is_link = |word: &Range<usize>| {
        atoms.binary_search_by_key(&word.start, |(span, _)| span.start).is_ok_and(|at| atoms[at].1)
            || source[word.clone()].starts_with("https://")
            || source[word.clone()].starts_with("http://")
    };
    for (index, physical) in raw.split_inclusive('\n').enumerate() {
        let line = physical.trim_end_matches(['\r', '\n']);
        let end = offset + line.len();
        let content_start = if index > 0 && is_quote { quote_end(line) } else { 0 };
        let prefix = &line[..content_start];
        let content = &line[content_start..];
        let start = offset + content_start;
        // The CommonMark parser can include a directive and its indented body
        // in one paragraph; the indentation belongs to the directive syntax.
        in_admonition = if in_admonition
            && (content.trim().is_empty() || content.starts_with('\t') || content.starts_with("    "))
        {
            true
        } else {
            admonition_title(content)
        };
        if in_admonition {
            offset += physical.len();
            continue;
        }
        let ends_without_eol = end == source.len() && !physical.ends_with('\n');
        let has_hard_break = offset + physical.len() < range.end && content.ends_with("  ");
        let content_end =
            if ends_without_eol || has_hard_break { start + content.trim_end_matches(horizontal).len() } else { end };
        let trimmed = &source[start..content_end];
        let local: Vec<_> = protected.iter().filter(|r| r.start < content_end && r.end > start).cloned().collect();
        let cuts = &emphasis_ends[emphasis_ends.partition_point(|&end| end < start)
            ..emphasis_ends.partition_point(|&end| end < content_end)];
        let words = prose_word_ranges(trimmed, start, &local, cuts);
        if words.is_empty() {
            offset += physical.len();
            continue;
        }
        let links: Vec<_> = words.iter().map(is_link).collect();
        let widths: Vec<_> = words.iter().map(|word| source[word.clone()].encode_utf16().count()).collect();
        let glued: Vec<_> = words
            .iter()
            .zip(&links)
            .map(|(word, &link)| {
                let token = &source[word.clone()];
                let ordered = token
                    .strip_suffix(['.', ')'])
                    .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
                link || ordered || token.chars().all(|c| c.is_ascii_punctuation())
            })
            .collect();
        let mut group_widths = widths.clone();
        for i in (0..words.len() - 1).rev() {
            if glued[i + 1] {
                let gap = word_gap(source, &words[i], &words[i + 1], links[i + 1] || !style.space_between_words).len();
                group_widths[i] += gap + group_widths[i + 1];
            }
        }
        let mut leading = words[0].start - start;
        if index > 0 && list_marker.is_some() && !is_quote {
            let previous = raw[..offset - range.start].trim_end_matches(['\r', '\n']);
            if previous.rsplit('\n').next().is_some_and(|line| marker(line.trim())) {
                leading = continuation_column;
            }
        }
        let keep_indent = index > 0 && (base_column > 0 || !prefix.is_empty());
        let mut col = if index == 0 { base_column } else { prefix.len() + if keep_indent { leading } else { 0 } };
        if index > 0
            && style.insert_quote_arrows
            && style.wrap_text
            && style.wrap_blockquotes
            && !prefix.is_empty()
            && links.get(1) == Some(&true)
            && style.margin.is_some_and(|margin| col + group_widths[0] > margin)
        {
            let eol = if physical.ends_with("\r\n") { "\r\n" } else { "\n" };
            put(changes, source, offset..offset, format!("{}{eol}", prefix.trim_end_matches(horizontal)));
        }
        let mut indent_after_wrap = continuation_indent;
        let mut detached_prefix = None;
        if index == 0
            && style.wrap_text
            && (style.wrap_blockquotes || !is_quote)
            && style.margin.is_some_and(|margin| col + group_widths[0] > margin)
        {
            let newline = if physical.ends_with("\r\n") { "\r\n" } else { "\n" };
            let split = if !is_quote && let Some(marker) = list_marker.as_ref() {
                // With no earlier word break, the first available wrap is the space after
                // the marker (or the checkbox). Preserve the distinction between those indents.
                let checkbox = matches!(source[marker.content..range.start].get(..3), Some("[ ]" | "[x]" | "[X]"));
                Some(if checkbox { (range.start, continuation_column) } else { (marker.end, marker.start - begin) })
            } else if is_quote && links.get(1) == Some(&true) {
                container.rfind('>').map(|last| (begin + last + 1, continuation_indent))
            } else {
                None
            };
            if let Some((split, indent)) = split {
                col = indent;
                indent_after_wrap = indent;
                let spaces = " ".repeat(indent);
                put(changes, source, split..range.start, format!("{newline}{spaces}"));
                detached_prefix = Some(spaces);
            }
        }
        let wrap_prefix = detached_prefix.as_deref().unwrap_or(&continuation);

        let mut output = if keep_indent { " ".repeat(leading) } else { String::new() };
        let mut column = col;
        for (i, word) in words.iter().enumerate() {
            let token = &source[word.clone()];
            let width = widths[i];
            if i > 0 {
                let breaks_block = glued[i] || token.starts_with(['#', '>', '<']);
                let gap = word_gap(source, &words[i - 1], word, links[i] || !style.space_between_words);
                if style.wrap_text
                    && (style.wrap_blockquotes || !is_quote)
                    && style.margin.is_some_and(|margin| column + gap.len() + group_widths[i] > margin)
                    && !breaks_block
                {
                    output.push_str(if physical.ends_with("\r\n") { "\r\n" } else { "\n" });
                    output.push_str(wrap_prefix);
                    // The marker is added after deciding where to wrap the content.
                    column = indent_after_wrap;
                } else {
                    output.push_str(gap);
                    column += gap.len();
                }
            }
            column += width;
            output.push_str(token);
        }
        put(changes, source, start..content_end, output);
        offset += physical.len();
    }
}

fn word_gap<'a>(source: &'a str, previous: &Range<usize>, next: &Range<usize>, preserve: bool) -> &'a str {
    if preserve || previous.end == next.start { &source[previous.end..next.start] } else { " " }
}

fn normalize_quote_markers(source: &str) -> String {
    let mut changes = Vec::new();
    let mut quote_list_depths = Vec::new();
    let mut list_items = 0;
    for (event, range) in parser(source) {
        match event {
            Event::Start(Tag::BlockQuote(_)) => {
                quote_list_depths.push(list_items);
                let line = &source[line_start(source, range.start)..range.start];
                if list_items > 0 && line.chars().any(|c| !horizontal(c) && c != '>') {
                    // This quote marker follows a list marker rather than leading the line.
                    let after = range.start + 1;
                    if source[after..range.end].chars().next().is_some_and(|c| !c.is_whitespace()) {
                        put(&mut changes, source, after..after, " ".into());
                    }
                }
            }
            Event::End(TagEnd::BlockQuote(_)) => {
                quote_list_depths.pop();
            }
            Event::Start(Tag::Item) => list_items += 1,
            Event::End(TagEnd::Item) => list_items -= 1,
            // Never scan fence contents or indented code for Markdown markers.
            // Inside a list, spaces after `>` can determine the paragraph's parent.
            Event::Start(Tag::Paragraph) if !quote_list_depths.is_empty() => {
                let mut offset = line_start(source, range.start);
                for physical in source[offset..range.end].split_inclusive('\n') {
                    let line = physical.trim_end_matches(['\r', '\n']);
                    let mut rest = line.trim_start_matches(horizontal);
                    for &quote_list_depth in &quote_list_depths {
                        let Some(after) = rest.strip_prefix('>') else { break };
                        rest = after.trim_start_matches(horizontal);
                        if rest.is_empty() {
                            break;
                        }
                        // Indentation before a list marker can decide which item it belongs to.
                        if marker(&rest[..end_of_word(rest)]) {
                            break;
                        }
                        if (list_items < 2 && quote_list_depth == list_items) || rest.len() == after.len() {
                            put(
                                &mut changes,
                                source,
                                offset + line.len() - after.len()..offset + line.len() - rest.len(),
                                " ".into(),
                            );
                        }
                    }
                    offset += physical.len();
                }
            }
            _ => {}
        }
    }
    apply(source, changes)
}

fn attribute_line(line: &str) -> bool {
    line.trim().strip_prefix('{').and_then(|line| line.strip_suffix('}')).is_some_and(|body| {
        let body = body.trim_start();
        body.starts_with(['.', '#']) || body.contains('=')
    })
}

fn join_soft_breaks(source: &str, keep_line_breaks: bool) -> String {
    let mut changes = Vec::new();
    let mut depth = 0;
    let mut list_depth = 0;
    let mut quote_depth = 0;
    let mut in_plain_paragraph = false;
    let mut last_atom_end = None;
    let mut events = parser(source).peekable();
    while let Some((event, range)) = events.next() {
        match event {
            Event::Start(tag) => {
                match tag {
                    Tag::Paragraph => {
                        // A CommonMark paragraph may also include a dialect directive.
                        in_plain_paragraph = depth == 0 && !source[range].lines().any(admonition_title);
                    }
                    Tag::Item => list_depth += 1,
                    Tag::BlockQuote(_) => quote_depth += 1,
                    _ => {}
                }
                depth += 1;
            }
            Event::End(tag) => {
                match tag {
                    TagEnd::Paragraph => in_plain_paragraph = false,
                    TagEnd::Item => list_depth -= 1,
                    TagEnd::BlockQuote(_) => quote_depth -= 1,
                    TagEnd::Link | TagEnd::Image => last_atom_end = Some(range.end),
                    _ => {}
                }
                depth -= 1;
            }
            Event::Code(_) => last_atom_end = Some(range.end),
            Event::SoftBreak if in_plain_paragraph || (list_depth > 0 && quote_depth == 0) => {
                let begin = line_start(source, range.start);
                let prev = source[begin..range.start].trim_end_matches(horizontal);
                let rest = &source[range.end..];
                let next = rest.trim_start_matches(horizontal);
                let next_line = next.split(['\r', '\n']).next().unwrap_or_default();
                let after_atom = last_atom_end.is_some_and(|end| {
                    end >= begin
                        && end <= range.start
                        && source[end..range.start].chars().all(|c| horizontal(c) || c.is_ascii_punctuation())
                });
                let after_url = prev
                    .split_ascii_whitespace()
                    .next_back()
                    .is_some_and(|word| word.starts_with("https://") || word.starts_with("http://"));
                if after_atom || after_url || matches!(events.peek(), Some((Event::Code(_), _))) {
                    continue;
                }
                if keep_line_breaks
                    && !next.starts_with('(')
                    && !matches!(
                        events.peek(),
                        Some((Event::Start(Tag::Emphasis | Tag::Strong | Tag::Strikethrough), _))
                    )
                {
                    continue;
                }
                if next.starts_with(['#', '>'])
                    || (list_depth > 0 && (marker(prev.trim()) || marker(next_line.trim())))
                    || (list_depth > 0 && (attribute_line(prev) || attribute_line(next_line)))
                    || admonition_title(prev)
                    || admonition_title(next_line)
                {
                    continue;
                }
                let space = if prev.ends_with('(') && !prev.ends_with("\\(") { "" } else { " " };
                put(&mut changes, source, begin + prev.len()..source.len() - next.len(), space.into());
            }
            _ => {}
        }
    }
    apply(source, changes)
}

fn compact_list_inline(event: &Event<'_>) -> bool {
    matches!(
        event,
        Event::Text(_)
            | Event::Code(_)
            | Event::InlineMath(_)
            | Event::InlineHtml(_)
            | Event::FootnoteReference(_)
            | Event::SoftBreak
            | Event::HardBreak
            | Event::Start(Tag::Emphasis | Tag::Strong | Tag::Strikethrough | Tag::Link { .. } | Tag::Image { .. })
    )
}

struct ListMarkerOnLine {
    start: usize,
    end: usize,
    content: usize,
}

fn list_marker_on_line(source: &str, item_start: usize, first_word: usize) -> Option<ListMarkerOnLine> {
    let begin = line_start(source, first_word);
    if item_start < begin || item_start >= first_word {
        return None;
    }
    let prefix = &source[item_start..first_word];
    let marker_start = item_start + prefix.len() - prefix.trim_start_matches(horizontal).len();
    let marker_end = marker_start + end_of_word(&source[marker_start..first_word]);
    let after_marker = &source[marker_end..first_word];
    let gap = after_marker.len() - after_marker.trim_start_matches(horizontal).len();
    Some(ListMarkerOnLine { start: marker_start, end: marker_end, content: marker_end + gap })
}

fn prose(source: &str, style: Style) -> String {
    let mut changes = Vec::new();
    let mut atoms = Vec::new();
    let mut emphasis_ends = Vec::new();
    for (event, range) in parser(source) {
        match event {
            Event::Start(Tag::Link { .. } | Tag::Image { .. }) => atoms.push((range, true)),
            Event::Code(_) | Event::InlineHtml(_) | Event::InlineMath(_) => atoms.push((range, false)),
            Event::End(TagEnd::Strong | TagEnd::Emphasis | TagEnd::Strikethrough) => emphasis_ends.push(range.end),
            _ => {}
        }
    }
    emphasis_ends.sort_unstable();
    let mut ancestors = Vec::new();
    let mut compact: Option<Range<usize>> = None;
    for (event, range) in parser(source) {
        if let Some(&(TagEnd::Item, item_start)) = ancestors.last() {
            // Tight lists emit inline events directly under Item, with no Paragraph wrapper.
            if compact_list_inline(&event) {
                compact = Some(compact.map_or_else(|| range.clone(), |current| current.start..range.end));
            } else if let Some(mut content) = compact.take() {
                let tail = &source[content.end..];
                content.end += tail.len() - tail.trim_start_matches(horizontal).len();
                paragraph(source, content, Some(item_start), &atoms, &emphasis_ends, style, &mut changes);
            }
        }
        match event {
            Event::Start(tag) => {
                let offset = range.start;
                if matches!(tag, Tag::Paragraph) {
                    let item_start = ancestors.last().and_then(|&(end, start)| (end == TagEnd::Item).then_some(start));
                    paragraph(source, range, item_start, &atoms, &emphasis_ends, style, &mut changes);
                }
                ancestors.push((tag.to_end(), offset));
            }
            Event::End(_) => {
                ancestors.pop();
            }
            _ => {}
        }
    }
    apply(source, changes)
}

pub(crate) fn format(source: &str, style: Style, selection: Option<Range<usize>>) -> String {
    let structured = structure(source, style, selection);
    let quoted = style.space_after_quote_marker.then(|| normalize_quote_markers(&structured));
    let recomposed = join_soft_breaks(quoted.as_deref().unwrap_or(&structured), style.keep_line_breaks);
    prose(&recomposed, style)
}
