//! Bounds for the syntax-decoration provider. The editor builds the snapshot
//! from the syntax tree it already has; this module only checks that the
//! snapshot and the marks stay inside the document.

use crate::{PluginSyntaxMark, SyntaxNodeSnapshot};
use ide_core::{Pos, Range};

/// Nodes included in one request, including ancestors of the requested ranges.
pub const MAX_SYNTAX_NODES: usize = 8_192;
/// Visible ranges plus sticky header lines.
pub const MAX_SYNTAX_RANGES: usize = 32;
pub const MAX_SYNTAX_NAME: usize = 128;
/// Same cap as the other editor providers.
pub const MAX_SYNTAX_MARKS: usize = 10_000;

/// Theme tokens the host maps onto `--syn-rainbow-1` … `--syn-rainbow-5`.
pub const SYNTAX_TOKENS: [&str; 5] = ["rainbow-1", "rainbow-2", "rainbow-3", "rainbow-4", "rainbow-5"];

/// `fg:RRGGBB/RRGGBB` is a dark/light pair. The token itself is the only
/// colour channel: no CSS, class name, or extra property is accepted.
fn foreground_pair(token: &str) -> bool {
    let Some(rest) = token.strip_prefix("fg:") else { return false };
    let Some((dark, light)) = rest.split_once('/') else { return false };
    hex6(dark) && hex6(light)
}

fn hex6(value: &str) -> bool {
    value.len() == 6 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyntaxSnapshotError {
    TooManyRanges,
    TooManyNodes,
    BadName,
    BadParent,
    BadRange,
}

struct Lines {
    lens: Vec<u32>,
}

impl Lines {
    fn new(text: &str) -> Self {
        let mut lens = Vec::new();
        for line in text.split('\n') {
            let line = line.strip_suffix('\r').unwrap_or(line);
            lens.push(u32::try_from(line.encode_utf16().count()).unwrap_or(u32::MAX));
        }
        if lens.is_empty() {
            lens.push(0);
        }
        Self { lens }
    }

    fn contains(&self, range: Range) -> bool {
        let ok = |p: Pos| (p.line as usize) < self.lens.len() && p.col <= self.lens[p.line as usize];
        ok(range.start) && ok(range.end) && range.start <= range.end
    }
}

fn overlaps(a: Range, b: Range) -> bool {
    a.start < b.end && b.start < a.end
}

fn parents_ok(nodes: &[SyntaxNodeSnapshot]) -> bool {
    let mut visiting = vec![false; nodes.len()];
    let mut checked = vec![false; nodes.len()];
    let mut path = Vec::new();
    for i in 0..nodes.len() {
        let mut next = Some(i);
        while let Some(index) = next {
            if index >= nodes.len() || visiting[index] {
                return false;
            }
            if checked[index] {
                break;
            }
            visiting[index] = true;
            path.push(index);
            next = nodes[index].parent.map(|parent| parent as usize);
        }
        for index in path.drain(..) {
            visiting[index] = false;
            checked[index] = true;
        }
    }
    true
}

/// Reject a snapshot the editor should not have sent. An empty range list is
/// valid and means there is nothing to ask.
pub fn validate_syntax_snapshot(
    text: &str,
    ranges: &[Range],
    nodes: &[SyntaxNodeSnapshot],
) -> Result<(), SyntaxSnapshotError> {
    if ranges.len() > MAX_SYNTAX_RANGES {
        return Err(SyntaxSnapshotError::TooManyRanges);
    }
    if nodes.len() > MAX_SYNTAX_NODES {
        return Err(SyntaxSnapshotError::TooManyNodes);
    }
    let lines = Lines::new(text);
    if ranges.iter().any(|r| !lines.contains(*r)) || nodes.iter().any(|n| !lines.contains(n.range)) {
        return Err(SyntaxSnapshotError::BadRange);
    }
    if nodes.iter().any(|n| n.name.is_empty() || n.name.len() > MAX_SYNTAX_NAME) {
        return Err(SyntaxSnapshotError::BadName);
    }
    if !parents_ok(nodes) {
        return Err(SyntaxSnapshotError::BadParent);
    }
    Ok(())
}

pub fn syntax_token_allowed(token: &str) -> bool {
    SYNTAX_TOKENS.contains(&token) || foreground_pair(token)
}

/// Keep marks the plugin may paint: an allowlisted token, a range inside the
/// document, and an overlap with a range the host asked about.
pub fn filter_syntax_marks(text: &str, ranges: &[Range], marks: Vec<PluginSyntaxMark>) -> Vec<PluginSyntaxMark> {
    let lines = Lines::new(text);
    marks
        .into_iter()
        .filter(|m| {
            syntax_token_allowed(&m.token)
                && m.range.start < m.range.end
                && lines.contains(m.range)
                && ranges.iter().any(|r| overlaps(m.range, *r))
        })
        .take(MAX_SYNTAX_MARKS)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn range(line: u32, col: u32, end_col: u32) -> Range {
        Range::new(Pos::new(line, col), Pos::new(line, end_col))
    }

    fn node(name: &str, parent: Option<u32>) -> SyntaxNodeSnapshot {
        SyntaxNodeSnapshot { name: name.into(), range: range(0, 0, 1), parent }
    }

    #[test]
    fn a_parent_outside_the_range_is_accepted() {
        let nodes = vec![node("Document", None), node("Key", Some(0))];
        assert_eq!(validate_syntax_snapshot("ab\n", &[range(0, 0, 1)], &nodes), Ok(()));
    }

    #[test]
    fn utf16_columns_follow_the_line() {
        let text = "a😀b\n";
        let ok = range(0, 0, 4);
        let past = range(0, 0, 5);
        assert!(validate_syntax_snapshot(text, &[ok], &[]).is_ok());
        assert_eq!(validate_syntax_snapshot(text, &[past], &[]), Err(SyntaxSnapshotError::BadRange));
    }

    #[test]
    fn an_empty_document_has_one_empty_line() {
        assert!(validate_syntax_snapshot("", &[range(0, 0, 0)], &[]).is_ok());
        assert_eq!(validate_syntax_snapshot("", &[range(1, 0, 0)], &[]), Err(SyntaxSnapshotError::BadRange));
    }

    #[test]
    fn a_bad_parent_rejects_the_snapshot() {
        let nodes = vec![node("A", Some(1)), node("B", Some(0))];
        assert_eq!(validate_syntax_snapshot("ab", &[range(0, 0, 1)], &nodes), Err(SyntaxSnapshotError::BadParent));
        let itself = vec![node("A", Some(0))];
        assert_eq!(validate_syntax_snapshot("ab", &[range(0, 0, 1)], &itself), Err(SyntaxSnapshotError::BadParent));
        let missing = vec![node("A", Some(3))];
        assert_eq!(validate_syntax_snapshot("ab", &[range(0, 0, 1)], &missing), Err(SyntaxSnapshotError::BadParent));
    }

    #[test]
    fn the_node_cap_is_enforced() {
        let nodes = vec![node("A", None); MAX_SYNTAX_NODES + 1];
        assert_eq!(validate_syntax_snapshot("a", &[range(0, 0, 1)], &nodes), Err(SyntaxSnapshotError::TooManyNodes));
    }

    #[test]
    fn marks_outside_the_request_or_the_token_list_are_dropped() {
        let asked = range(0, 0, 2);
        let marks = vec![
            PluginSyntaxMark { range: asked, token: "rainbow-2".into() },
            PluginSyntaxMark { range: asked, token: "red".into() },
            PluginSyntaxMark { range: range(0, 4, 5), token: "rainbow-1".into() },
            PluginSyntaxMark { range: Range::new(Pos::new(0, 8), Pos::new(0, 1)), token: "rainbow-1".into() },
            PluginSyntaxMark { range: Range::new(Pos::new(9, 0), Pos::new(9, 1)), token: "rainbow-1".into() },
        ];
        let kept = filter_syntax_marks("hello", &[asked], marks);
        assert_eq!(kept, vec![PluginSyntaxMark { range: asked, token: "rainbow-2".into() }]);
    }

    #[test]
    fn a_foreground_pair_is_kept_and_css_is_rejected() {
        let asked = range(0, 0, 2);
        let good = "fg:80CBC4/23766F";
        let marks = vec![
            PluginSyntaxMark { range: asked, token: good.into() },
            PluginSyntaxMark { range: asked, token: "fg:80cbc4/23766f".into() },
            PluginSyntaxMark { range: asked, token: "fg:#80CBC4/#23766F".into() },
            PluginSyntaxMark { range: asked, token: "fg:80CBC4/23766F;color:red".into() },
            PluginSyntaxMark { range: asked, token: "fg:80CBC4/url(http://evil)".into() },
            PluginSyntaxMark { range: asked, token: "red; color: expression(1)".into() },
            PluginSyntaxMark { range: asked, token: "rainbow-6".into() },
            PluginSyntaxMark { range: asked, token: "rainbow-1".into() },
        ];
        let kept = filter_syntax_marks("hello", &[asked], marks);
        assert_eq!(
            kept.iter().map(|mark| mark.token.as_str()).collect::<Vec<_>>(),
            vec![good, "fg:80cbc4/23766f", "rainbow-1"]
        );
    }
}
