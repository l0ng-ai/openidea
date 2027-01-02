//! Ruff configuration referenced by a project's `.pre-commit-config.yaml`.
//!
//! Pre-commit files are read with a small line scanner for the one thing Ruff
//! needs from them: the `--config` argument of a Ruff hook. No YAML dependency.

use std::path::{Path, PathBuf};

/// The existing configuration file named by a Ruff hook in `root/.pre-commit-config.yaml`.
pub(super) fn ruff_configuration(root: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(root.join(".pre-commit-config.yaml")).ok()?;
    let body = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let lines: Vec<&str> = body.lines().map(|line| line.trim_end_matches('\r')).collect();
    Scanner {
        root,
        lines: &lines,
        index: 0,
        repo_is_ruff: false,
        hooks_indent: None,
        hook_indent: None,
        block_args_indent: None,
        hook: None,
    }
    .run()
}

struct Hook {
    id: String,
    args: Vec<String>,
}

impl Hook {
    fn new() -> Self {
        Self { id: String::new(), args: Vec::new() }
    }

    /// The hook's `--config` target when it exists, preferring the last `--config`
    /// as Ruff's CLI does.
    fn configuration(&self, root: &Path) -> Option<PathBuf> {
        if self.id != "ruff" && !self.id.starts_with("ruff-") {
            return None;
        }
        let mut config = None;
        let mut args = self.args.iter();
        while let Some(arg) = args.next() {
            if arg == "--config" {
                if let Some(value) = args.next() {
                    config = Some(value.as_str());
                }
            } else if let Some(value) = arg.strip_prefix("--config=")
                && !value.is_empty()
            {
                config = Some(value);
            }
        }
        let value = config?;
        let path = Path::new(value);
        let path = if path.is_absolute() { path.to_path_buf() } else { root.join(path) };
        // YAML spells paths with `/`; rebuild the joined path with the platform's separators.
        let path: PathBuf = path.components().collect();
        path.is_file().then_some(path)
    }
}

struct Scanner<'a> {
    root: &'a Path,
    lines: &'a [&'a str],
    index: usize,
    repo_is_ruff: bool,
    hooks_indent: Option<usize>,
    hook_indent: Option<usize>,
    block_args_indent: Option<usize>,
    hook: Option<Hook>,
}

impl Scanner<'_> {
    fn run(mut self) -> Option<PathBuf> {
        while self.index < self.lines.len() {
            let line = self.lines[self.index];
            self.index += 1;
            let uncommented = strip_comment(line);
            let trimmed = uncommented.trim();
            if trimmed.is_empty() {
                continue;
            }
            let indent = indentation(line);
            let item = list_item(trimmed);

            if let Some(rest) = item
                && let Some((key, value)) = key_value(rest)
                && key == "repo"
            {
                if let Some(config) = self.take_hook_configuration() {
                    return Some(config);
                }
                self.repo_is_ruff = parse_scalar(value).to_ascii_lowercase().contains("ruff-pre-commit");
                self.hooks_indent = None;
                self.hook_indent = None;
                continue;
            }
            if !self.repo_is_ruff {
                continue;
            }
            if let Some(args_indent) = self.block_args_indent {
                if let Some(rest) = item
                    && indent >= args_indent
                {
                    if let Some(hook) = &mut self.hook {
                        hook.args.push(parse_scalar(rest));
                    }
                    continue;
                }
                self.block_args_indent = None;
            }
            if item.is_none()
                && let Some((key, _)) = key_value(trimmed)
                && key == "hooks"
                && self.hook_indent.is_none_or(|hook_indent| indent <= hook_indent)
            {
                if let Some(config) = self.take_hook_configuration() {
                    return Some(config);
                }
                self.hooks_indent = Some(indent);
                self.hook_indent = None;
                continue;
            }
            if self.hooks_indent.is_some() {
                if let Some(rest) = item {
                    let starts_hook = self.hook_indent.is_none_or(|hook_indent| indent == hook_indent);
                    if starts_hook {
                        if let Some(config) = self.take_hook_configuration() {
                            return Some(config);
                        }
                        self.hook_indent = Some(indent);
                        self.hook = Some(Hook::new());
                        if let Some((key, value)) = key_value(rest) {
                            self.hook_key(&key, value, indent + 2);
                        }
                    }
                    continue;
                }
                if self.hook_indent.is_some_and(|hook_indent| indent > hook_indent)
                    && let Some((key, value)) = key_value(trimmed)
                {
                    self.hook_key(&key, value, indent);
                }
            }
        }
        self.take_hook_configuration()
    }

    fn hook_key(&mut self, key: &str, value: &str, key_indent: usize) {
        match key {
            "id" => {
                if let Some(hook) = &mut self.hook {
                    hook.id = parse_scalar(value);
                }
            }
            "args" => {
                if value.trim().is_empty() {
                    self.block_args_indent = Some(key_indent);
                } else if value.trim_start().starts_with('[') {
                    let args = self.read_flow_list(value);
                    if let Some(hook) = &mut self.hook {
                        hook.args.extend(args);
                    }
                }
            }
            _ => {}
        }
    }

    fn read_flow_list(&mut self, value: &str) -> Vec<String> {
        let mut text = strip_comment(value).trim().to_owned();
        while flow_list_inner(&text).is_none() && self.index < self.lines.len() {
            let next_line = self.lines[self.index];
            self.index += 1;
            let next = strip_comment(next_line).trim();
            if !next.is_empty() {
                text.push(' ');
                text.push_str(next);
            }
        }
        flow_list_inner(&text).map(split_flow_items).unwrap_or_default()
    }

    fn take_hook_configuration(&mut self) -> Option<PathBuf> {
        let hook = self.hook.take()?;
        self.block_args_indent = None;
        hook.configuration(self.root)
    }
}

fn indentation(line: &str) -> usize {
    line.bytes().take_while(|b| *b == b' ' || *b == b'\t').count()
}

fn list_item(trimmed: &str) -> Option<&str> {
    let rest = trimmed.strip_prefix('-')?;
    if rest.is_empty() {
        Some(rest)
    } else if rest.starts_with([' ', '\t']) {
        Some(rest.trim_start())
    } else {
        None
    }
}

/// `key: value` outside quotes, with the key unquoted.
fn key_value(text: &str) -> Option<(String, &str)> {
    let mut quote = None;
    let mut escaped = false;
    for (index, c) in text.char_indices() {
        if let Some(q) = quote {
            if q == '"' && escaped {
                escaped = false;
            } else if q == '"' && c == '\\' {
                escaped = true;
            } else if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' => quote = Some(c),
            ':' => {
                let key = text[..index].trim();
                if !key.is_empty() {
                    return Some((parse_scalar(key), text[index + 1..].trim()));
                }
            }
            _ => {}
        }
    }
    None
}

/// A YAML scalar up to its trailing comment, unquoted and unescaped.
fn parse_scalar(raw: &str) -> String {
    let trimmed = strip_comment(raw).trim();
    if let Some(rest) = trimmed.strip_prefix('"') {
        let mut out = String::new();
        let mut chars = rest.chars();
        while let Some(c) = chars.next() {
            match c {
                '"' => break,
                '\\' => match chars.next() {
                    Some('\\') => out.push('\\'),
                    Some('"') => out.push('"'),
                    Some('/') => out.push('/'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                },
                _ => out.push(c),
            }
        }
        return out;
    }
    if let Some(rest) = trimmed.strip_prefix('\'') {
        let mut out = String::new();
        let mut chars = rest.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '\'' {
                if chars.peek() == Some(&'\'') {
                    chars.next();
                    out.push('\'');
                } else {
                    break;
                }
            } else {
                out.push(c);
            }
        }
        return out;
    }
    trimmed.to_owned()
}

/// `text` without a `#` comment outside quotes.
fn strip_comment(text: &str) -> &str {
    let mut quote = None;
    let mut escaped = false;
    let mut previous_space = true;
    for (index, c) in text.char_indices() {
        if let Some(q) = quote {
            if q == '"' && escaped {
                escaped = false;
            } else if q == '"' && c == '\\' {
                escaped = true;
            } else if c == q {
                quote = None;
            }
            previous_space = false;
            continue;
        }
        match c {
            '#' if previous_space => return &text[..index],
            '"' | '\'' => {
                quote = Some(c);
                previous_space = false;
            }
            _ => previous_space = c.is_whitespace(),
        }
    }
    text
}

/// The contents between the matching `[` and `]`, when the list is complete.
fn flow_list_inner(text: &str) -> Option<&str> {
    let start = text.find('[')?;
    let mut depth = 0usize;
    let mut quote = None;
    let mut escaped = false;
    for (offset, c) in text[start..].char_indices() {
        if let Some(q) = quote {
            if q == '"' && escaped {
                escaped = false;
            } else if q == '"' && c == '\\' {
                escaped = true;
            } else if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' => quote = Some(c),
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    let end = start + offset;
                    return Some(&text[start + 1..end]);
                }
            }
            _ => {}
        }
    }
    None
}

fn split_flow_items(inner: &str) -> Vec<String> {
    let mut items = Vec::new();
    let mut start = 0;
    let mut quote = None;
    let mut escaped = false;
    for (index, c) in inner.char_indices() {
        if let Some(q) = quote {
            if q == '"' && escaped {
                escaped = false;
            } else if q == '"' && c == '\\' {
                escaped = true;
            } else if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' => quote = Some(c),
            ',' => {
                push_item(&mut items, &inner[start..index]);
                start = index + 1;
            }
            _ => {}
        }
    }
    push_item(&mut items, &inner[start..]);
    items
}

fn push_item(items: &mut Vec<String>, raw: &str) {
    let value = parse_scalar(raw);
    if !value.is_empty() {
        items.push(value);
    }
}
