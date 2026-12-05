//! Rewrite parsed list markers without changing their numbers or contents.
use std::{borrow::Cow, collections::BTreeMap, ops::Range};

use pulldown_cmark::{Event, Tag, TagEnd};

use crate::format::{Replacement, apply, line_start, parser};

#[derive(Clone, Copy)]
pub(crate) struct Markers {
    pub(crate) bullet: Option<u8>,
    pub(crate) delimiter: Option<u8>,
}

impl Markers {
    pub(crate) fn enabled(self) -> bool {
        self.bullet.is_some() || self.delimiter.is_some()
    }

    pub(crate) fn for_list(self, ordered: bool) -> Option<u8> {
        if ordered { self.delimiter } else { self.bullet }
    }
}

fn marker_range(source: &str, item: Range<usize>, ordered: bool) -> Option<Range<usize>> {
    let raw = &source[item.clone()];
    let marker = raw.trim_start_matches([' ', '\t']);
    let start = item.start + raw.len() - marker.len();
    let digits = if ordered { marker.bytes().take_while(u8::is_ascii_digit).count() } else { 0 };
    let end = start + digits;
    let byte = *source.as_bytes().get(end)?;
    let valid = if ordered { digits > 0 && matches!(byte, b'.' | b')') } else { matches!(byte, b'-' | b'+' | b'*') };
    valid.then_some(start..end + 1)
}

struct List {
    ordered: bool,
    touched: bool,
    changes: Vec<(usize, u8)>,
}

fn thematic_break(tail: &[u8]) -> bool {
    let Some(&symbol @ (b'-' | b'*' | b'_')) = tail.first() else { return false };
    let mut count = 0;
    for &byte in tail {
        if byte == symbol {
            count += 1;
        } else if !matches!(byte, b' ' | b'\t' | b'\r') {
            return false;
        }
    }
    count >= 3
}

pub(crate) fn rewrite<'a>(source: &'a str, markers: Markers, selection: Option<&Range<usize>>) -> Cow<'a, str> {
    if !markers.enabled() {
        return Cow::Borrowed(source);
    }
    let mut lists = Vec::new();
    let mut parents = Vec::new();
    let mut starts_by_line: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (event, range) in parser(source) {
        match event {
            Event::Start(Tag::List(number)) => {
                let content = source[range.clone()].trim_end_matches(['\r', '\n', ' ', '\t']);
                let touched = selection.is_none_or(|s| s.start < range.start + content.len() && range.start < s.end);
                parents.push(lists.len());
                lists.push(List { ordered: number.is_some(), touched, changes: Vec::new() });
            }
            Event::Start(Tag::Item) => {
                let Some(&index) = parents.last() else { continue };
                let list = &mut lists[index];
                let Some(marker) = marker_range(source, range, list.ordered) else { continue };
                let line = line_start(source, marker.start);
                starts_by_line.entry(line).or_default().push(marker.start);
                let at = marker.end - 1;
                let target = markers.for_list(list.ordered);
                if list.touched
                    && let Some(byte) = target
                    && source.as_bytes()[at] != byte
                {
                    list.changes.push((at, byte));
                }
            }
            Event::End(TagEnd::List(_)) => {
                parents.pop();
            }
            _ => {}
        }
    }

    // Keep an entire list unchanged if rewriting it would turn an item into
    // a thematic break. Recheck after suppression since lists can share a line.
    loop {
        let mut lines: BTreeMap<usize, Vec<(usize, usize, u8)>> = BTreeMap::new();
        for (index, list) in lists.iter().enumerate() {
            for &(at, byte) in &list.changes {
                lines.entry(line_start(source, at)).or_default().push((index, at, byte));
            }
        }
        if lines.is_empty() {
            return Cow::Borrowed(source);
        }
        let mut blocked = Vec::new();
        for (line, changes) in lines {
            let mut candidate = source[line..].split('\n').next().unwrap_or_default().as_bytes().to_vec();
            for &(_, offset, byte) in &changes {
                candidate[offset - line] = byte;
            }
            if starts_by_line[&line].iter().any(|&start| thematic_break(&candidate[start - line..])) {
                blocked.extend(changes.into_iter().map(|(index, _, _)| index));
            }
        }
        if blocked.is_empty() {
            break;
        }
        for index in blocked {
            lists[index].changes.clear();
        }
    }
    Cow::Owned(apply(
        source,
        lists
            .into_iter()
            .flat_map(|list| list.changes)
            .map(|(at, byte)| Replacement { range: at..at + 1, text: char::from(byte).to_string() })
            .collect(),
    ))
}
