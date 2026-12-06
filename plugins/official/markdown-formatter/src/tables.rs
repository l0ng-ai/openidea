//! Format parsed pipe tables without changing the markup inside cells.
use std::ops::Range;

use pulldown_cmark::{Alignment, Event, Tag};
use unicode_width::UnicodeWidthStr;

use crate::format::{Replacement, apply, line_start, parser};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum TableStyle {
    Aligned,
    Compact,
    Tight,
}

fn prefix_len(text: &str) -> usize {
    let mut at = 0;
    for (i, byte) in text.bytes().enumerate() {
        if matches!(byte, b' ' | b'\t' | b'>') {
            at = i + 1;
        } else {
            break;
        }
    }
    at
}

fn pipe_offsets(row: &str) -> impl Iterator<Item = usize> + '_ {
    let mut escaped = false;
    row.bytes().enumerate().filter_map(move |(offset, c)| {
        let is_separator = c == b'|' && !escaped;
        escaped = c == b'\\' && !escaped;
        is_separator.then_some(offset)
    })
}

/// Layout of the block is independent from alignment or padding of its cells.
pub(crate) fn normalize_layout(source: &str, range: Range<usize>, changes: &mut Vec<Replacement>) {
    let mut offset = line_start(source, range.start);
    let mut eol = "\n";
    for (index, physical) in source[offset..range.end].split_inclusive('\n').enumerate() {
        if index == 0 && physical.ends_with("\r\n") {
            eol = "\r\n";
        }
        // The parser accepts prose without a pipe as a one-cell body row.
        if index >= 2 && pipe_offsets(physical).next().is_none() {
            changes.push(Replacement { range: offset..offset, text: eol.to_owned() });
            break;
        }
        let indent = physical.len() - physical.trim_start_matches([' ', '\t']).len();
        if indent > 0 {
            changes.push(Replacement { range: offset..offset + indent, text: String::new() });
        }
        offset += physical.len();
    }
}

struct Row<'a> {
    range: Range<usize>,
    cells: Vec<&'a str>,
    left_pipe: bool,
    right_pipe: bool,
}

fn cells(raw: &str, start: usize, bare_start: usize) -> Option<Row<'_>> {
    let significant = raw.trim_end_matches([' ', '\t']);
    let mut pipes = pipe_offsets(significant).peekable();
    let first = *pipes.peek()?;
    let left_pipe = first == 0;
    let mut begin = 0;
    if left_pipe {
        pipes.next();
        begin = 1;
    }
    let mut cells = Vec::new();
    for pipe in pipes {
        cells.push(raw[begin..pipe].trim_matches(' '));
        begin = pipe + 1;
    }
    let right_pipe = begin == significant.len() && (!left_pipe || !cells.is_empty());
    if !right_pipe {
        cells.push(raw[begin..].trim_matches(' '));
    }
    let kept_start = if left_pipe { start } else { bare_start };
    let end = start + if right_pipe { significant.len() } else { raw.len() };
    Some(Row { range: kept_start..end, cells, left_pipe, right_pipe })
}

// Tabs belong to the cell's source text, but do not contribute to padding width.
fn cell_width(s: &str) -> usize {
    s.split('\t').map(UnicodeWidthStr::width).sum()
}

fn separator(width: usize, alignment: Alignment) -> String {
    let (left, right) = match alignment {
        Alignment::None => ("", ""),
        Alignment::Left => (":", ""),
        Alignment::Center => (":", ":"),
        Alignment::Right => ("", ":"),
    };
    format!("{left}{}{right}", "-".repeat(width - left.len() - right.len()))
}

fn pad(cell: &str, width: usize, alignment: Alignment, bare_edge: bool) -> String {
    let room = width.saturating_sub(cell_width(cell));
    let left = match alignment {
        Alignment::Center => room / 2,
        Alignment::Right => room - 1,
        _ => 1,
    };
    // At an unguarded line start, four spaces can make this an indented code
    // block instead of a table. Keep the column width by padding on the right.
    let left = if bare_edge { left.min(3) } else { left };
    let right = room - left;
    format!("{:left$}{cell}{:right$}", "", "")
}

fn table(
    source: &str,
    range: Range<usize>,
    align: &[Alignment],
    style: TableStyle,
    selected: Option<&Range<usize>>,
    top_level: bool,
) -> Option<Vec<Replacement>> {
    let mut rows = Vec::new();
    let mut at = line_start(source, range.start);
    let lines = source[at..range.end].split_inclusive('\n');
    // The separator row has no cell padding before its first dash or pipe.
    // Its indent distinguishes enclosing list/quote prefixes from cell padding.
    let container_prefix = if top_level { 0 } else { prefix_len(lines.clone().nth(1)?) };
    for physical in lines {
        let line = physical.trim_end_matches(['\r', '\n']);
        let prefix = prefix_len(line);
        if rows.len() >= 2 && pipe_offsets(&line[prefix..]).next().is_none() {
            break;
        }
        let bare_start = at + prefix.min(container_prefix);
        let row = cells(&line[prefix..], at + prefix, bare_start)?;
        if row.cells.len() != align.len() {
            // Avoid adding or dropping cells when the source has irregular rows.
            return None;
        }
        rows.push(row);
        at += physical.len();
    }
    if rows.len() < 2 {
        return None;
    }
    // The table postprocessor uses inclusive intersection, including a selection
    // whose end just reaches the header. The table does not own the following EOL.
    if selected.is_some_and(|s| s.end < range.start || s.start > rows.last().unwrap().range.end) {
        return None;
    }
    let mut widths = Vec::with_capacity(align.len());
    for (i, alignment) in align.iter().copied().enumerate() {
        if style != TableStyle::Aligned {
            widths.push(
                3 + usize::from(matches!(alignment, Alignment::Left | Alignment::Center))
                    + usize::from(matches!(alignment, Alignment::Right | Alignment::Center)),
            );
            continue;
        }
        let data = rows.iter().enumerate().filter(|(index, _)| *index != 1).map(|(_, row)| row.cells[i]);
        let mut size = data.clone().map(|cell| cell_width(cell) + 2).max()?;
        if data.clone().all(str::is_empty) {
            size = size.max(rows[1].cells[i].len());
        }
        size = size.max(if alignment == Alignment::Center { 3 } else { 2 });
        widths.push(size);
    }
    Some(
        rows.into_iter()
            .enumerate()
            .filter_map(|(i, row)| {
                let mut text = if row.left_pipe { "|".to_owned() } else { String::new() };
                for (j, cell) in row.cells.into_iter().enumerate() {
                    let width = widths[j];
                    let formatted = if i == 1 {
                        let rule = separator(width, align[j]);
                        if style == TableStyle::Compact { format!(" {rule} ") } else { rule }
                    } else {
                        match style {
                            TableStyle::Aligned => pad(cell, width, align[j], j == 0 && !row.left_pipe),
                            TableStyle::Compact if cell.is_empty() => " ".to_owned(),
                            TableStyle::Compact => format!(" {cell} "),
                            TableStyle::Tight => cell.to_owned(),
                        }
                    };
                    text.push_str(&formatted);
                    if j + 1 < align.len() || row.right_pipe {
                        text.push('|');
                    }
                }
                (source[row.range.clone()] != text).then_some(Replacement { range: row.range, text })
            })
            .collect(),
    )
}

pub(crate) fn format_tables_in_range(source: &str, style: TableStyle, selected: Option<Range<usize>>) -> String {
    let mut changes = Vec::new();
    let mut depth = 0;
    for (event, range) in parser(source) {
        match event {
            Event::Start(tag) => {
                if let Tag::Table(align) = tag
                    && let Some(edits) = table(source, range, &align, style, selected.as_ref(), depth == 0)
                {
                    changes.extend(edits);
                }
                depth += 1;
            }
            Event::End(_) => depth -= 1,
            _ => {}
        }
    }
    apply(source, changes)
}
