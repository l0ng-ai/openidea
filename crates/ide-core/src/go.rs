//! Go module paths shared by project builds and run detection.
use crate::{CancellationToken, project_roots};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};

/// Without a go.work, a go.mod can be anywhere, including under src/ or another module.
/// Search breadth first so a large subtree cannot consume the budget ahead of its siblings.
pub fn discover_modules(root: &Path, skip_dir: &dyn Fn(&Path) -> bool, cancel: &CancellationToken) -> Vec<PathBuf> {
    discover_with_limits(root, skip_dir, cancel, 4_000, 100_000)
}

fn discover_with_limits(
    root: &Path,
    skip_dir: &dyn Fn(&Path) -> bool,
    cancel: &CancellationToken,
    mut remaining_dirs: usize,
    mut remaining_entries: usize,
) -> Vec<PathBuf> {
    let mut pending = VecDeque::from([root.to_path_buf()]);
    let mut modules = Vec::new();
    while let Some(dir) = pending.pop_front() {
        if cancel.is_cancelled() {
            break;
        }
        if dir.join("go.mod").is_file() {
            modules.push(dir.clone());
        }
        if remaining_dirs == 0 || remaining_entries == 0 {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut children = Vec::new();
        for entry in entries.take(remaining_entries) {
            if cancel.is_cancelled() {
                break;
            }
            remaining_entries -= 1;
            let Ok(entry) = entry else { continue };
            if entry.file_type().is_ok_and(|t| t.is_dir())
                && !project_roots::is_skipped_dir(&entry.file_name().to_string_lossy())
            {
                let path = entry.path();
                if !skip_dir(&path) {
                    children.push(path);
                }
            }
        }
        children.sort_unstable();
        children.truncate(remaining_dirs);
        remaining_dirs -= children.len();
        pending.extend(children);
    }
    // An unusually wide directory must not hide modules the normal shallow scan would find.
    if !cancel.is_cancelled() && (remaining_dirs == 0 || remaining_entries == 0) {
        modules.extend(project_roots::discover_matching_skipping(
            root,
            project_roots::SEARCH_DEPTH,
            false,
            cancel,
            skip_dir,
            |dir| dir.join("go.mod").is_file(),
        ));
    }
    modules.sort_unstable();
    modules.dedup();
    modules
}

/// Module directories from a go.work file. Quoted paths and comments follow Go's file syntax.
pub fn work_modules(text: &str) -> Vec<PathBuf> {
    let mut tokens = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\n' | '(' | ')' => tokens.push(ch.to_string()),
            ch if ch.is_whitespace() => {}
            '/' if chars.peek() == Some(&'/') => {
                for c in chars.by_ref() {
                    if c == '\n' {
                        tokens.push("\n".into());
                        break;
                    }
                }
            }
            '"' | '`' => {
                let Some(token) = quoted_work_path(&mut chars, ch) else { return Vec::new() };
                tokens.push(token);
            }
            _ => {
                let mut token = ch.to_string();
                while chars.peek().is_some_and(|c| !c.is_whitespace() && *c != '(' && *c != ')') {
                    token.push(chars.next().unwrap());
                }
                tokens.push(token);
            }
        }
    }
    let mut out = Vec::new();
    let mut start = true;
    let mut tokens = tokens.into_iter();
    while let Some(token) = tokens.next() {
        if token == "\n" {
            start = true;
            continue;
        }
        if start
            && token == "use"
            && let Some(path) = tokens.next()
        {
            if path == "(" {
                let mut paths = Vec::new();
                let mut closed = false;
                for path in tokens.by_ref() {
                    if path == ")" {
                        closed = true;
                        break;
                    }
                    if path != "\n" && !path.is_empty() {
                        paths.push(PathBuf::from(path));
                    }
                }
                if closed {
                    out.extend(paths);
                }
            } else if path != "\n" && !path.is_empty() {
                out.push(PathBuf::from(path));
            }
        }
        start = false;
    }
    let mut seen = std::collections::HashSet::new();
    out.retain(|path| seen.insert(path.clone()));
    out
}

fn quoted_work_path(chars: &mut std::iter::Peekable<std::str::Chars<'_>>, quote: char) -> Option<String> {
    let mut bytes = Vec::new();
    while let Some(ch) = chars.next() {
        if ch == quote {
            return String::from_utf8(bytes).ok();
        }
        if ch == '\\' && quote == '"' {
            let escaped = chars.next()?;
            let byte = match escaped {
                'a' => 7,
                'b' => 8,
                'f' => 12,
                'n' => 10,
                'r' => 13,
                't' => 9,
                'v' => 11,
                '\\' => b'\\',
                '"' => b'"',
                'x' => {
                    let digits: String = chars.by_ref().take(2).collect();
                    if digits.len() != 2 {
                        return None;
                    }
                    u8::from_str_radix(&digits, 16).ok()?
                }
                'u' | 'U' => {
                    let width = if escaped == 'u' { 4 } else { 8 };
                    let digits: String = chars.by_ref().take(width).collect();
                    if digits.len() != width {
                        return None;
                    }
                    let ch = char::from_u32(u32::from_str_radix(&digits, 16).ok()?)?;
                    bytes.extend_from_slice(ch.to_string().as_bytes());
                    continue;
                }
                '0'..='7' => {
                    let digits = format!("{escaped}{}", chars.by_ref().take(2).collect::<String>());
                    if digits.len() != 3 {
                        return None;
                    }
                    u8::from_str_radix(&digits, 8).ok()?
                }
                _ => return None,
            };
            bytes.push(byte);
        } else {
            if ch == '\n' && quote == '"' {
                return None;
            }
            bytes.extend_from_slice(ch.to_string().as_bytes());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_walk_preserves_shallow_modules_and_exclusions() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for path in ["", "services/org/api", "a/b/c/src", "excluded/pkg", "vendor/sub", "node_modules/lib"] {
            let dir = root.join(path);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("go.mod"), "module example.com/test\n").unwrap();
        }
        let cancel = CancellationToken::new();
        let skip = |dir: &Path| dir.ends_with("excluded");
        for (dirs, entries) in [(1, 100), (100, 1)] {
            assert_eq!(
                discover_with_limits(root, &skip, &cancel, dirs, entries),
                [root.to_path_buf(), root.join("a/b/c/src"), root.join("services/org/api")]
            );
        }
        cancel.cancel();
        assert!(discover_modules(root, &skip, &cancel).is_empty());
    }
}
