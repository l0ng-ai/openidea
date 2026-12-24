//! The functions, mixins and variables a Sass stylesheet gets from other files: through `@use`,
//! `@forward` and `@import`, and through the `additionalData` a bundler puts before every stylesheet
//! (Vite, Nuxt, Vue CLI). The language server resolves them within one file only.

use crate::file_refs;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum SassMemberKind {
    Function,
    Mixin,
    Variable,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SassMember {
    pub kind: SassMemberKind,
    /// As it is written here: with a `@forward`'s prefix, a variable without its `$`.
    pub name: String,
    /// The namespace it is reached through (`utils.calcSize()`), `None` when it needs none.
    pub namespace: Option<String>,
    /// The parameters of a function or mixin (`$a, $b: 1`), or a variable's value.
    pub detail: String,
    pub path: PathBuf,
    /// Byte range of the declared name in the text of `path`.
    pub range: std::ops::Range<usize>,
}

/// Files read for one stylesheet at most: a design system forwards dozens.
const MAX_FILES: usize = 400;

/// A rule outside every block: `head` is its text up to `{` or `;`, comments blanked.
struct Rule<'a> {
    head: &'a str,
    at: usize,
}

/// `text` with its comments blanked byte for byte, so offsets stay valid.
fn without_comments(text: &str) -> String {
    let mut out = text.as_bytes().to_vec();
    let bytes = text.as_bytes();
    let (mut i, mut quote) = (0, None);
    while i < bytes.len() {
        match (quote, bytes[i]) {
            (Some(_), b'\\') => i += 1,
            (Some(q), c) if c == q || c == b'\n' => quote = None,
            (Some(_), _) => {}
            (None, c @ (b'"' | b'\'')) => quote = Some(c),
            (None, b'/') if bytes.get(i + 1) == Some(&b'*') => {
                let end = text[i + 2..].find("*/").map_or(bytes.len(), |n| i + 2 + n + 2);
                out[i..end].iter_mut().filter(|b| **b != b'\n').for_each(|b| *b = b' ');
                i = end;
                continue;
            }
            // `url(https://…)` is no comment.
            (None, b'/') if bytes.get(i + 1) == Some(&b'/') && (i == 0 || bytes[i - 1] != b':') => {
                let end = text[i..].find('\n').map_or(bytes.len(), |n| i + n);
                out[i..end].fill(b' ');
                i = end;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    // Only whole comments were replaced, by ASCII.
    String::from_utf8(out).unwrap_or_default()
}

/// The top-level rules of `text`. In the indented syntax they are its unindented lines.
fn rules(text: &str, indented: bool) -> Vec<Rule<'_>> {
    let mut out = Vec::new();
    let mut push = |from: usize, to: usize| {
        let raw = &text[from..to];
        let head = raw.trim();
        if !head.is_empty() {
            out.push(Rule { head, at: from + raw.len() - raw.trim_start().len() });
        }
    };
    if indented {
        let mut at = 0;
        for line in text.split_inclusive('\n') {
            if !line.starts_with([' ', '\t']) {
                push(at, at + line.len());
            }
            at += line.len();
        }
        return out;
    }
    let (mut depth, mut parens, mut start, mut quote, mut escaped) = (0usize, 0usize, 0, None, false);
    for (i, c) in text.char_indices() {
        if let Some(q) = quote {
            if !escaped && (c == q || c == '\n') {
                quote = None;
            }
            escaped = c == '\\' && !escaped;
            continue;
        }
        match c {
            '"' | '\'' => (quote, escaped) = (Some(c), false),
            '(' => parens += 1,
            ')' => parens = parens.saturating_sub(1),
            '{' => {
                if depth == 0 {
                    push(start, i);
                }
                depth += 1;
            }
            '}' => {
                depth = depth.saturating_sub(1);
                (start, parens) = (i + 1, 0);
            }
            ';' if depth == 0 && parens == 0 => {
                push(start, i);
                start = i + 1;
            }
            _ => {}
        }
    }
    if depth == 0 {
        push(start, text.len());
    }
    out
}

fn ident_len(text: &str) -> usize {
    text.find(|c: char| !(c.is_alphanumeric() || c == '-' || c == '_')).unwrap_or(text.len())
}

/// Sass reads `-` and `_` in a name as the same character.
fn same_name(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).all(|(a, b)| a == b || (is_dash(a) && is_dash(b)))
}

fn is_dash(b: u8) -> bool {
    b == b'-' || b == b'_'
}

/// The member `rule` declares.
fn declared(rule: &Rule<'_>, path: &Path) -> Option<SassMember> {
    let head = rule.head;
    let (kind, skip) = if head.starts_with('$') {
        (SassMemberKind::Variable, 1)
    } else if let Some(rest) = head.strip_prefix("@function") {
        (SassMemberKind::Function, head.len() - rest.trim_start().len())
    } else if let Some(rest) = head.strip_prefix("@mixin") {
        (SassMemberKind::Mixin, head.len() - rest.trim_start().len())
    } else {
        let rest = head.strip_prefix('=')?;
        (SassMemberKind::Mixin, head.len() - rest.trim_start().len())
    };
    let rest = &head[skip..];
    let len = ident_len(rest);
    if len == 0 {
        return None;
    }
    let after = rest[len..].trim_start();
    let detail = match kind {
        SassMemberKind::Variable => {
            let value = after.strip_prefix(':')?.trim();
            value.strip_suffix("!default").unwrap_or(value).trim_end()
        }
        _ => after.strip_prefix('(').and_then(|p| p.rfind(')').map(|end| p[..end].trim())).unwrap_or_default(),
    };
    Some(SassMember {
        kind,
        name: rest[..len].to_owned(),
        namespace: None,
        detail: detail.split_whitespace().collect::<Vec<_>>().join(" "),
        path: path.to_path_buf(),
        range: rule.at + skip..rule.at + skip + len,
    })
}

/// The quoted string `text` starts with and what follows it.
fn quoted(text: &str) -> Option<(&str, &str)> {
    let quote = text.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    let end = text[1..].find(quote)? + 1;
    Some((&text[1..end], &text[end + 1..]))
}

/// `keyword` at the start of `text`, as a whole word, and what follows it.
fn after_word<'a>(text: &'a str, keyword: &str) -> Option<&'a str> {
    let rest = text.trim_start().strip_prefix(keyword)?;
    rest.starts_with(|c: char| c.is_whitespace() || c == '"' || c == '\'').then(|| rest.trim_start())
}

/// `lib/_buttons.scss` is used as `buttons`.
fn default_namespace(url: &str) -> &str {
    let name = url.rsplit('/').next().unwrap_or(url);
    let name = name.strip_prefix('_').unwrap_or(name);
    name.split('.').next().unwrap_or(name)
}

struct Reader<'a> {
    root: Option<&'a Path>,
    /// The text of a file, from its editor when it is open.
    read: &'a dyn Fn(&Path) -> Option<String>,
    files: usize,
}

impl Reader<'_> {
    fn resolve(&self, url: &str, from: &Path) -> Option<PathBuf> {
        if url.starts_with("//") {
            return None;
        }
        if url.contains(':') {
            // `C:/project/main.scss`, as a bundler configuration computes it; else a web address.
            let path = Path::new(url);
            let name = path.file_name().filter(|_| path.is_absolute())?.to_str()?;
            let beside = path.with_file_name("_.scss");
            return file_refs::resolve(&format!("./{name}"), &beside, self.root, &[]).filter(|p| p.is_file());
        }
        // The style block of a component imports as a Sass file beside it would.
        let as_sass = if is_sass(from) { from.to_path_buf() } else { from.with_extension("scss") };
        let url = url.strip_prefix('~').unwrap_or(url);
        if let Some(rest) = url.strip_prefix("@/") {
            // `@/` is the source folder of the package, by the convention of Vite and Vue projects.
            let dirs = from.ancestors().skip(1).take_while(|d| self.root.is_none_or(|root| d.starts_with(root)));
            let package = { dirs }.find(|d| d.join("package.json").is_file());
            let found = package.and_then(|dir| {
                let base = dir.join("src").join("_.scss");
                file_refs::resolve(&format!("./{rest}"), &base, self.root, &[])
            });
            if let Some(found) = found.filter(|p| p.is_file()) {
                return Some(found);
            }
        }
        file_refs::resolve(url, &as_sass, self.root, &[]).filter(|p| p.is_file())
    }

    /// What `file` offers to a stylesheet that loads it: its own members and those it forwards or imports.
    fn exports(&mut self, file: &Path, open: &mut HashSet<PathBuf>) -> Vec<SassMember> {
        if self.files >= MAX_FILES || !open.insert(file.to_path_buf()) {
            return Vec::new();
        }
        self.files += 1;
        let mut out = Vec::new();
        if let Some(text) = (self.read)(file) {
            let text = without_comments(&text);
            for rule in rules(&text, file.extension().is_some_and(|e| e == "sass")) {
                if let Some(member) = declared(&rule, file) {
                    // Assigned again: the first declaration stays the one to go to.
                    if !out.iter().any(|m: &SassMember| m.kind == member.kind && same_name(&m.name, &member.name)) {
                        out.push(member);
                    }
                } else if let Some(rest) = after_word(rule.head, "@forward") {
                    out.extend(self.forwarded(rest, file, open));
                } else if let Some(rest) = after_word(rule.head, "@import") {
                    out.extend(self.imported(rest, file, open));
                }
            }
        }
        open.remove(file);
        out
    }

    /// `"src/list" as list-* hide $x, reset`
    fn forwarded(&mut self, rest: &str, from: &Path, open: &mut HashSet<PathBuf>) -> Vec<SassMember> {
        let Some((url, mut rest)) = quoted(rest) else { return Vec::new() };
        let Some(file) = self.resolve(url, from) else { return Vec::new() };
        let mut prefix = "";
        if let Some(after) = after_word(rest, "as") {
            let len = ident_len(after);
            prefix = &after[..len];
            rest = after[len..].trim_start_matches('*');
        }
        let list = |keyword: &str| {
            after_word(rest, keyword).map(|names| {
                let names = names.split(" with").next().unwrap_or(names);
                names.split(',').map(|n| n.trim().to_owned()).collect::<Vec<_>>()
            })
        };
        let (show, hide) = (list("show"), list("hide"));
        let mut members = self.exports(&file, open);
        members.retain_mut(|m| {
            if is_private(&m.name) {
                return false;
            }
            m.name.insert_str(0, prefix);
            let named = |names: &Vec<String>| {
                names.iter().any(|n| match n.strip_prefix('$') {
                    Some(n) => m.kind == SassMemberKind::Variable && same_name(n, &m.name),
                    None => m.kind != SassMemberKind::Variable && same_name(n, &m.name),
                })
            };
            show.as_ref().is_none_or(named) && !hide.as_ref().is_some_and(named)
        });
        members
    }

    /// `"a", "b"`: everything the files hold, without a namespace.
    fn imported(&mut self, mut rest: &str, from: &Path, open: &mut HashSet<PathBuf>) -> Vec<SassMember> {
        let mut out = Vec::new();
        while let Some((url, after)) = quoted(rest.trim_start()) {
            if let Some(file) = self.resolve(url, from) {
                out.extend(self.exports(&file, open));
            }
            let Some(next) = after.trim_start().strip_prefix(',') else { break };
            rest = next;
        }
        out
    }

    /// `"src/corners" as c with (…)`
    fn used(&mut self, rest: &str, from: &Path, open: &mut HashSet<PathBuf>) -> Vec<SassMember> {
        let Some((url, rest)) = quoted(rest) else { return Vec::new() };
        let Some(file) = self.resolve(url, from) else { return Vec::new() };
        let namespace = match after_word(rest, "as") {
            Some(after) if after.starts_with('*') => None,
            Some(after) => Some(after[..ident_len(after)].to_owned()),
            None => Some(default_namespace(url).to_owned()),
        };
        let mut members = self.exports(&file, open);
        members.retain(|m| !is_private(&m.name));
        members.iter_mut().for_each(|m| m.namespace = namespace.clone());
        members
    }

    fn loaded_by(&mut self, text: &str, from: &Path, indented: bool) -> Vec<SassMember> {
        let mut open = HashSet::from([from.to_path_buf()]);
        let mut out = Vec::new();
        for rule in rules(text, indented) {
            if let Some(rest) = after_word(rule.head, "@use") {
                out.extend(self.used(rest, from, &mut open));
            } else if let Some(rest) = after_word(rule.head, "@import") {
                out.extend(self.imported(rest, from, &mut open));
            }
        }
        out
    }
}

fn is_private(name: &str) -> bool {
    name.starts_with(['-', '_'])
}

fn is_sass(path: &Path) -> bool {
    path.extension().is_some_and(|e| e == "scss" || e == "sass")
}

/// The members of other files `text` can name: `text` is a stylesheet, or the style block of a
/// component, at `from`. Members of `from` itself are the language server's.
pub fn visible(
    text: &str,
    from: &Path,
    indented: bool,
    root: Option<&Path>,
    read: &dyn Fn(&Path) -> Option<String>,
) -> Vec<SassMember> {
    let mut reader = Reader { root, read, files: 0 };
    let mut out = reader.loaded_by(&without_comments(text), from, indented);
    if let Some((config, data)) = root.and_then(|root| additional_data(from, root, read)) {
        let data = without_comments(&data);
        let mut added = reader.loaded_by(&data, from, false);
        if added.is_empty() {
            // A relative path there is often written from the config's folder.
            added = reader.loaded_by(&data, &config.with_extension("scss"), false);
        }
        out.extend(added);
    }
    out.retain(|m| m.path != from);
    let mut seen = HashSet::new();
    out.retain(|m| seen.insert((m.kind, m.namespace.clone(), m.name.replace('_', "-"))));
    out
}

/// The Sass in the `<style lang="scss">` blocks of a component (Vue, Svelte, Astro), and whether it
/// is in the indented syntax.
pub fn style_blocks(text: &str) -> (String, bool) {
    static STYLE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r#"(?s)<style\b[^>]*?\blang\s*=\s*["']?(scss|sass)\b[^>]*>(.*?)</style"#).unwrap()
    });
    let mut out = String::new();
    let mut indented = false;
    for block in STYLE.captures_iter(text) {
        indented = &block[1] == "sass";
        out.push_str(&block[2]);
        out.push('\n');
    }
    (out, indented)
}

const BUNDLER_CONFIGS: [&str; 3] = ["vite.config", "nuxt.config", "vue.config"];

/// The nearest bundler configuration above `from` and the Sass it puts before every stylesheet, when
/// that can be read without running it.
fn additional_data(from: &Path, root: &Path, read: &dyn Fn(&Path) -> Option<String>) -> Option<(PathBuf, String)> {
    let above = from.ancestors().skip(1).take_while(|dir| dir.starts_with(root));
    let config = above
        .flat_map(|dir| BUNDLER_CONFIGS.iter().map(move |name| dir.join(name)))
        .flat_map(|base| {
            ["ts", "js", "mts", "mjs", "cts", "cjs"].map(|ext| base.with_extension(format!("config.{ext}")))
        })
        .find(|path| path.is_file())?;
    let text = read(&config)?;
    if !text.contains("additionalData") {
        return None;
    }
    // Constants the configuration imports are followed within the project.
    let read = |path: &Path| if path.starts_with(root) && path.is_file() { read(path) } else { None };
    // The first of `less`, `scss`… blocks whose data loads a Sass module.
    let data = ide_language::bundler_additional_data(&text, &config, &read)
        .into_iter()
        .find(|data| data.contains("@use") || data.contains("@import"))?;
    Some((config, data))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in files {
            let path = dir.path().join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        dir
    }

    /// The members `from` sees as `name(detail) @file`, in order.
    fn seen(dir: &tempfile::TempDir, from: &str, text: &str) -> Vec<String> {
        let read = |p: &Path| std::fs::read_to_string(p).ok();
        visible(text, &dir.path().join(from), from.ends_with(".sass"), Some(dir.path()), &read)
            .into_iter()
            .map(|m| {
                let file = std::fs::read_to_string(&m.path).unwrap();
                let declared = &file[m.range.clone()];
                assert!(m.name.ends_with(declared), "{declared} at the range of {}", m.name);
                let ns = m.namespace.map(|n| format!("{n}.")).unwrap_or_default();
                let sigil = if m.kind == SassMemberKind::Variable { "$" } else { "" };
                let path = m.path.strip_prefix(dir.path()).unwrap().to_string_lossy().replace('\\', "/");
                format!("{ns}{sigil}{}({}) @{path}", m.name, m.detail)
            })
            .collect()
    }

    const MAIN: &str = "// @function no($x)\n/* $no: 1; */\n@use 'sass:math';\n$gap: 4px !default;\n$_own: 1;\n\
        @function calcSize($val, $unit: 1px) {\n  $local: 2;\n  @return calc($val * $unit);\n}\n\
        @mixin card { color: red; }\n.a { $b: 1; background: url(https://x.y/z); }\n";

    #[test]
    fn a_used_module_is_reached_through_its_namespace() {
        let dir = project(&[("_main.scss", MAIN)]);
        let of = |ns: &str| {
            [
                format!("{ns}$gap(4px) @_main.scss"),
                format!("{ns}calcSize($val, $unit: 1px) @_main.scss"),
                format!("{ns}card() @_main.scss"),
            ]
        };
        assert_eq!(seen(&dir, "page.scss", "@use 'main.scss' as *;"), of(""));
        assert_eq!(seen(&dir, "page.scss", "@use \"main\";\n.a { width: 1px }"), of("main."));
        assert_eq!(seen(&dir, "page.scss", "@use 'main' as u with ($gap: 2px);"), of("u."));
        assert_eq!(seen(&dir, "page.sass", "@use 'main' as u\n.a\n  color: red\n"), of("u."));
        assert!(seen(&dir, "page.scss", "// @use 'main';\n@use 'missing';").is_empty());
        // An import brings the private ones along, a component's block works like a file.
        assert_eq!(seen(&dir, "App.vue", "@import 'main';").len(), 4);
    }

    #[test]
    fn style_blocks_of_a_component_are_read_together() {
        let vue = "<template><p/></template>\n<style lang=\"scss\" scoped>\n@use 'a';\n</style>\n<style>.x{}</style>\n\
            <style scoped lang='scss'>@use 'b';</style>";
        assert_eq!(style_blocks(vue), ("\n@use 'a';\n\n@use 'b';\n".into(), false));
        assert_eq!(style_blocks("<style lang=\"less\">@a: 1;</style>"), (String::new(), false));
    }

    #[test]
    fn forwards_are_followed_with_their_prefix_and_lists() {
        let dir = project(&[
            ("lib/_index.scss", "@forward 'a' as a-*;\n@forward 'b' hide $two, three;\n@forward 'index';"),
            ("lib/_a.scss", "$one: 1;\n@function f() { @return 1; }"),
            ("lib/_b.scss", "$two: 2;\n@function three() { @return 3; }\n@mixin four($x) {}"),
        ]);
        assert_eq!(
            seen(&dir, "page.scss", "@use 'lib';"),
            ["lib.$a-one(1) @lib/_a.scss", "lib.a-f() @lib/_a.scss", "lib.four($x) @lib/_b.scss"]
        );
    }

    #[test]
    fn the_bundlers_additional_data_counts_for_every_stylesheet() {
        let config = r#"export default { css: { preprocessorOptions: {
            less: { additionalData: '@x: 1;' },
            scss: { additionalData: `@use "@/styles/main.scss" as *;` } } } }"#;
        let dir = project(&[
            ("web/package.json", "{}"),
            ("web/vite.config.ts", config),
            ("web/src/styles/main.scss", "@function calcSize($v) { @return $v; }"),
            ("old/vue.config.js", "module.exports = { additionalData: '@import \"./vars.scss\";' }"),
            ("old/vars.scss", "$a: 1;"),
        ]);
        let calc = ["calcSize($v) @web/src/styles/main.scss"];
        assert_eq!(seen(&dir, "web/src/App.vue", ""), calc);
        assert_eq!(seen(&dir, "web/src/pages/page.scss", ".a { width: calcSize(1) }"), calc);
        assert!(seen(&dir, "web/src/styles/main.scss", "").is_empty(), "not to itself");
        assert_eq!(seen(&dir, "old/src/page.scss", ""), ["$a(1) @old/vars.scss"]);
        assert!(seen(&dir, "page.scss", "").is_empty());
    }

    #[test]
    fn additional_data_may_name_the_file_through_imported_constants() {
        let paths = "import path from 'path'\nimport { fileURLToPath } from 'node:url'\n\
            export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')\n\
            export const ASSETS_ROOT = path.resolve(PROJECT_ROOT, 'services/resources/assets')\n\
            export const SCSS_MAIN_FILE = path.resolve(ASSETS_ROOT, 'scss/main.scss')\n";
        let config = "import { SCSS_MAIN_FILE } from './vite/paths'\n\
            export default { css: { preprocessorOptions: { scss: {\n\
            additionalData: `@use \"${SCSS_MAIN_FILE}\" as *;` } } } }";
        let dir = project(&[
            ("vite.config.js", config),
            ("vite/paths.ts", paths),
            ("services/resources/assets/scss/main.scss", "@function calcSize($val) { @return $val; }"),
        ]);
        let calc = ["calcSize($val) @services/resources/assets/scss/main.scss"];
        assert_eq!(seen(&dir, "src/page.scss", ".a { width: calcSize(10px); }"), calc);
        assert_eq!(seen(&dir, "src/App.vue", ""), calc);
    }
}
