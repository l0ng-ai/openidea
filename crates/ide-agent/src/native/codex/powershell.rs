//! What a simple PowerShell command does, for the commands Codex leaves unclassified on
//! Windows. Only one cmdlet with literal arguments and known parameters is recognised;
//! anything else stays the command it is.

use serde_json::{Value, json};

/// The parameters of a cmdlet (lower case): those taking a value and the plain switches.
struct Params {
    values: &'static [&'static str],
    switches: &'static [&'static str],
}

const READ: Params = Params {
    values: &["path", "literalpath", "totalcount", "head", "first", "tail", "last", "encoding", "readcount"],
    switches: &["raw"],
};
const LIST: Params = Params {
    values: &["path", "literalpath", "filter", "include", "exclude", "depth"],
    switches: &["recurse", "name", "file", "directory", "force", "hidden"],
};
const SEARCH: Params = Params {
    values: &["pattern", "path", "literalpath", "include", "exclude", "context", "encoding"],
    switches: &["simplematch", "casesensitive", "allmatches", "list", "quiet"],
};
const RIPGREP_VALUES: &[&str] = &[
    "-g",
    "--glob",
    "-t",
    "--type",
    "-T",
    "--type-not",
    "-A",
    "-B",
    "-C",
    "--context",
    "-m",
    "--max-count",
    "--max-depth",
];
const RIPGREP_SWITCHES: &[&str] = &[
    "-n",
    "--line-number",
    "-i",
    "--ignore-case",
    "-S",
    "--smart-case",
    "-s",
    "--case-sensitive",
    "-F",
    "--fixed-strings",
    "-w",
    "--word-regexp",
    "-l",
    "--files-with-matches",
    "-c",
    "--count",
    "-u",
    "-uu",
    "-uuu",
    "--hidden",
    "--no-ignore",
    "--no-heading",
    "--heading",
];

/// Title, ACP kind and locations of `script` run in `cwd`; `None` when it isn't plainly a
/// read, a listing or a search.
pub(super) fn title(script: &str, cwd: Option<&str>) -> Option<(String, &'static str, Vec<Value>)> {
    let words = words(script)?;
    let (name, args) = words.split_first()?;
    match name.text.to_ascii_lowercase().as_str() {
        "get-content" | "gc" | "cat" | "type" => {
            let args = Args::parse(args, &READ)?;
            let path = args.path(0)?;
            let file = path.rsplit(['\\', '/']).next().filter(|f| !f.is_empty() && *f != "." && *f != "..")?;
            let location = absolute(path, cwd).map(|path| json!({ "path": path }));
            args.no_more_than(1)?;
            Some((format!("Read {file}"), "read", location.into_iter().collect()))
        }
        "get-childitem" | "gci" | "dir" | "ls" => {
            let args = Args::parse(args, &LIST)?;
            let named = args.value("path").or(args.value("literalpath")).is_some();
            // The second positional argument is the filter.
            args.no_more_than(if named { 1 } else { 2 })?;
            let path = match args.path(0) {
                Some(path) => shown(path, cwd),
                None if args.positional.is_empty() => ".".to_owned(),
                None => return None,
            };
            Some((format!("List {path}"), "search", Vec::new()))
        }
        "select-string" | "sls" => {
            let args = Args::parse(args, &SEARCH)?;
            let (pattern, next) = match args.value("pattern") {
                Some(pattern) => (pattern, 0),
                None => (args.positional.first()?.as_str(), 1),
            };
            let path = args.path(next)?;
            args.no_more_than(next + 1)?;
            Some((format!("Search {pattern} in {}", shown(path, cwd)), "search", Vec::new()))
        }
        "rg" | "rg.exe" => ripgrep(args, cwd),
        _ => None,
    }
}

fn ripgrep(args: &[Word], cwd: Option<&str>) -> Option<(String, &'static str, Vec<Value>)> {
    let mut positional = Vec::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if !arg.text.starts_with('-') {
            positional.push(arg.text.as_str());
        } else if RIPGREP_VALUES.contains(&arg.text.as_str()) {
            args.next()?;
        } else if !RIPGREP_SWITCHES.contains(&arg.text.as_str()) {
            return None;
        }
    }
    let title = match positional[..] {
        [pattern] => format!("Search {pattern}"),
        [pattern, path] if file_system(path) => format!("Search {pattern} in {}", shown(path, cwd)),
        _ => return None,
    };
    Some((title, "search", Vec::new()))
}

struct Word {
    text: String,
    quoted: bool,
}

/// The words of one simple command; `None` for anything PowerShell would evaluate: several
/// statements, pipelines, redirections, variables, subexpressions, arrays, comments.
fn words(script: &str) -> Option<Vec<Word>> {
    let mut words = Vec::new();
    let mut chars = script.trim().chars().peekable();
    while let Some(&c) = chars.peek() {
        if c == ' ' || c == '\t' {
            chars.next();
            continue;
        }
        let mut word = Word { text: String::new(), quoted: matches!(c, '\'' | '"') };
        if word.quoted {
            chars.next();
            loop {
                match chars.next()? {
                    q if q == c && chars.peek() == Some(&c) => {
                        chars.next();
                        word.text.push(c);
                    }
                    q if q == c => break,
                    '$' | '`' if c == '"' => return None,
                    '\n' | '\r' => return None,
                    other => word.text.push(other),
                }
            }
            // `'a'b` is not a plain word.
            if chars.peek().is_some_and(|c| !matches!(c, ' ' | '\t')) {
                return None;
            }
        } else {
            while let Some(c) = chars.next_if(|c| !matches!(c, ' ' | '\t')) {
                if c.is_whitespace() || "|;&<>(){}$@`'\",#".contains(c) {
                    return None;
                }
                word.text.push(c);
            }
        }
        words.push(word);
    }
    Some(words)
}

#[derive(Default)]
struct Args {
    named: Vec<(String, String)>,
    positional: Vec<String>,
}

impl Args {
    fn parse(words: &[Word], known: &Params) -> Option<Self> {
        let mut args = Self::default();
        let mut words = words.iter();
        while let Some(word) = words.next() {
            let parameter = word.text.strip_prefix('-').filter(|_| !word.quoted);
            let Some(parameter) = parameter.map(str::to_ascii_lowercase) else {
                args.positional.push(word.text.clone());
                continue;
            };
            if known.values.contains(&parameter.as_str()) {
                args.named.push((parameter, words.next()?.text.clone()));
            } else if !known.switches.contains(&parameter.as_str()) {
                return None;
            }
        }
        Some(args)
    }

    fn value(&self, name: &str) -> Option<&str> {
        self.named.iter().find(|(n, _)| n == name).map(|(_, value)| value.as_str())
    }

    /// The file system path it works on, named or the positional argument at `at`.
    fn path(&self, at: usize) -> Option<&str> {
        self.value("path")
            .or(self.value("literalpath"))
            .or(self.positional.get(at).map(String::as_str))
            .filter(|path| file_system(path))
    }

    /// `None` with more positional arguments than the `count` that are understood.
    fn no_more_than(&self, count: usize) -> Option<()> {
        let named = usize::from(self.value("path").or(self.value("literalpath")).is_some());
        (self.positional.len() + named <= count).then_some(())
    }
}

/// Not a path of another provider (`Env:PATH`, `HKLM:\Software`).
fn file_system(path: &str) -> bool {
    !path.is_empty() && path.find(':').is_none_or(|at| at == 1 && path.as_bytes()[0].is_ascii_alphabetic())
}

fn is_absolute(path: &str) -> bool {
    path.starts_with(['\\', '/']) || path.as_bytes().get(1) == Some(&b':')
}

/// `path` as a file to open, when that is certain.
fn absolute(path: &str, cwd: Option<&str>) -> Option<String> {
    if path.contains(['*', '?', '[']) || path.starts_with('~') || path.split(['\\', '/']).any(|part| part == "..") {
        return None;
    }
    if is_absolute(path) {
        return Some(path.to_owned());
    }
    let cwd = cwd?.trim_end_matches(['\\', '/']);
    let separator = if cwd.contains('\\') { '\\' } else { '/' };
    Some(format!("{cwd}{separator}{}", without_dot(path)))
}

fn without_dot(path: &str) -> &str {
    path.strip_prefix(".\\").or_else(|| path.strip_prefix("./")).filter(|rest| !rest.is_empty()).unwrap_or(path)
}

/// `path` as titles show it: relative to `cwd` when inside it.
fn shown(path: &str, cwd: Option<&str>) -> String {
    cwd.map(|cwd| cwd.trim_end_matches(['\\', '/']))
        .and_then(|cwd| path.get(..cwd.len()).filter(|head| head.eq_ignore_ascii_case(cwd)).map(|_| &path[cwd.len()..]))
        .and_then(|rest| rest.strip_prefix(['\\', '/']))
        .filter(|rest| !rest.is_empty())
        .unwrap_or_else(|| without_dot(path))
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn titled(script: &str) -> Option<(String, &'static str, Vec<Value>)> {
        title(script, Some(r"C:\repo"))
    }

    #[test]
    fn reads_name_the_file_and_locate_it() {
        for (script, file, path) in [
            ("Get-Content README.md -TotalCount 220", "README.md", Some(r"C:\repo\README.md")),
            (r"gc .\src\main.rs", "main.rs", Some(r"C:\repo\src\main.rs")),
            (r"get-content -Raw -LiteralPath 'C:\other\it''s.txt'", "it's.txt", Some(r"C:\other\it's.txt")),
            (r#"cat "docs/a b.md" -Tail 5"#, "a b.md", Some(r"C:\repo\docs/a b.md")),
            (r"type ..\x.txt", "x.txt", None),
            ("Get-Content -Path *.md", "*.md", None),
        ] {
            let locations: Vec<Value> = path.map(|p| json!({ "path": p })).into_iter().collect();
            assert_eq!(titled(script), Some((format!("Read {file}"), "read", locations)), "{script}");
        }
    }

    #[test]
    fn listings_and_searches_name_what_they_cover() {
        for (script, title) in [
            ("Get-ChildItem", "List ."),
            ("Get-ChildItem -Path src -Recurse -Filter *.rs", "List src"),
            (r"gci C:\Repo\src *.rs -File", "List src"),
            (r"ls -Force D:\data", r"List D:\data"),
            (r#"Select-String -Pattern "foo bar" -Path src/"#, "Search foo bar in src/"),
            (r"sls foo .\src\a.rs -SimpleMatch", r"Search foo in src\a.rs"),
            ("rg -n -g '*.rs' \"fn main\" src", "Search fn main in src"),
            ("rg TODO", "Search TODO"),
        ] {
            assert_eq!(titled(script), Some((title.to_owned(), "search", Vec::new())), "{script}");
        }
    }

    #[test]
    fn anything_else_stays_a_command() {
        for script in [
            "",
            "Get-Content",
            "Get-Content a.txt; Remove-Item a.txt",
            "Get-Content a.txt | Set-Content b.txt",
            "Get-Content a.txt > b.txt",
            "Get-Content a.txt\nRemove-Item a.txt",
            "Get-Content a.txt, b.txt",
            "Get-Content a.txt b.txt",
            "Get-Content -Path a.txt b.txt",
            "Get-Content $env:USERPROFILE\\x",
            "Get-Content \"$(rm x)\"",
            "Get-Content (Join-Path a b)",
            "Get-Content a.txt -Wait",
            "Get-Content Env:PATH",
            "Get-ChildItem HKLM:\\Software",
            "Get-ChildItem a b c",
            "Select-String foo",
            "Remove-Item a.txt",
            "rg --pre cmd foo",
            "rg foo a b",
            "rg --files",
            "'Get-Content",
        ] {
            assert_eq!(titled(script), None, "{script}");
        }
    }
}
