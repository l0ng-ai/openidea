//! Keep only a bounded excerpt per tool call. The full file may have changed again by the time it is opened.
use crate::{AgentDiffPreview, AgentToolDiff};
use ide_core::IpcPath;
use serde_json::Value;

/// A file path from an agent's tool call. On Windows some adapters (Antigravity's `agy acp`) send
/// a `file://` URL's pathname, `/C:/a/b`, which Windows can't open: the drive path drops the `/`.
pub(super) fn agent_path(p: &str) -> IpcPath {
    IpcPath(if cfg!(windows) { without_url_slash(p) } else { p }.into())
}

/// `/C:/a` and `/C:\a` without the slash before the drive letter; anything else unchanged.
fn without_url_slash(p: &str) -> &str {
    match p.as_bytes() {
        [b'/', drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic() => &p[1..],
        _ => p,
    }
}

#[derive(Default)]
pub(super) struct PreviewBudget {
    bytes: usize,
    lines: usize,
}

impl PreviewBudget {
    pub fn diff(&mut self, item: &Value) -> AgentToolDiff {
        let field = |key: &str| item.get(key).and_then(Value::as_str).unwrap_or_default();
        self.preview(
            agent_path(field("path")),
            field("oldText"),
            field("newText"),
            field("unifiedDiff"),
            item.get("wholeFile").and_then(Value::as_bool).unwrap_or(false),
        )
    }

    pub fn preview(&mut self, path: IpcPath, old: &str, new: &str, patch: &str, whole: bool) -> AgentToolDiff {
        let mut diff = AgentToolDiff { path, added: 0, removed: 0, preview: None, after_tool_id: None };
        let mut preview = AgentDiffPreview { patch: String::new(), numbered: true, truncated: false };
        let mut push = |prefix: &str, text: &str| {
            let size = prefix.len() + text.len() + 1;
            if preview.truncated || self.bytes + size > 16 * 1024 || self.lines >= 160 {
                preview.truncated = true;
                return false;
            }
            self.bytes += size;
            self.lines += 1;
            preview.patch.push_str(prefix);
            preview.patch.push_str(text);
            preview.patch.push('\n');
            true
        };

        // Codex, ACP v2 and Claude's structured result carry the original file offsets.
        if let Some(start) = patch.lines().position(|l| l.starts_with("@@ ")) {
            for line in patch.lines().skip(start) {
                match line.as_bytes().first() {
                    Some(b'+') => diff.added += 1,
                    Some(b'-') => diff.removed += 1,
                    Some(b' ' | b'@') => {}
                    _ => continue,
                }
                push("", line);
            }
        } else {
            // Edit inputs are often just the replaced fragment. Never use their offsets as file positions.
            preview.numbered = whole;
            let hunks = ide_vcs::diff_hunks(old, new);
            for h in &hunks {
                diff.added += h.lines;
                diff.removed += h.old_lines;
            }
            let normalized = new.replace("\r\n", "\n").replace('\r', "\n");
            let lines: Vec<_> = normalized.lines().collect();
            for (i, h) in hunks.iter().enumerate() {
                let before = h.start > 0 && (i == 0 || hunks[i - 1].start + hunks[i - 1].lines + 1 < h.start);
                let end = h.start + h.lines;
                let after = end < lines.len() as u32 && hunks.get(i + 1).is_none_or(|next| next.start > end);
                let context = u32::from(before) + u32::from(after);
                let range = |start: u32, len: u32| {
                    let offset = start - u32::from(before) + u32::from(len + context > 0);
                    format!("{offset},{}", len + context)
                };
                let header = format!("@@ -{} +{} @@", range(h.old_start, h.old_lines), range(h.start, h.lines));
                if !push("", &header) {
                    break;
                }
                if before {
                    push(" ", lines[h.start as usize - 1]);
                }
                if !h.old_text.lines().all(|l| push("-", l))
                    || !lines[h.start as usize..end as usize].iter().all(|l| push("+", l))
                {
                    break;
                }
                if after {
                    push(" ", lines[end as usize]);
                }
            }
        }
        if preview.patch.lines().any(|l| l.starts_with(['+', '-'])) {
            diff.preview = Some(preview);
        }
        diff
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn drops_the_url_slash_before_a_drive_letter() {
        assert_eq!(without_url_slash("/C:/p/src/A.java"), "C:/p/src/A.java");
        assert_eq!(without_url_slash("/d:\\p\\a.rs"), "d:\\p\\a.rs");
        for kept in ["/p/a.rs", "C:/p/a.rs", "/C:", "/C:a", "/1:/a", "//C:/a", "a"] {
            assert_eq!(without_url_slash(kept), kept);
        }
    }

    #[cfg(windows)]
    #[test]
    fn opens_an_agent_s_url_drive_path_on_windows() {
        let diff = PreviewBudget::default().diff(&json!({"path": "/C:/p/a.rs", "newText": "a\n"}));
        assert_eq!(diff.path, IpcPath("C:/p/a.rs".into()));
    }

    #[test]
    fn bounds_preview_across_files_without_truncating_stats() {
        let mut budget = PreviewBudget::default();
        let item = json!({"path":"a", "wholeFile":true, "newText":"abc\n".repeat(300)});
        let diff = budget.diff(&item);
        let preview = diff.preview.unwrap();
        assert!(preview.numbered && preview.truncated);
        assert_eq!(preview.patch.lines().count(), 160);
        assert_eq!(diff.added, 300);
        let next = budget.diff(&item);
        assert_eq!(next.added, 300);
        assert!(next.preview.is_none());
        assert!(PreviewBudget::default().diff(&json!({"newText":"é".repeat(10000)})).preview.is_none());
    }

    #[test]
    fn old_history_still_loads() {
        let diff: AgentToolDiff = serde_json::from_value(json!({"path":"a", "added":1, "removed":1})).unwrap();
        assert!(diff.preview.is_none());
    }
}
