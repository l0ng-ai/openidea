//! Android resources of the modules the last Gradle sync reported: what `res/` defines and where
//! `R.type.name` (Kotlin, Java) and `@type/name` (resource XML, `AndroidManifest.xml`) use it.
//!
//! Nothing is indexed ahead of time: a query walks the modules' folders and parses only the files
//! whose modification time or size changed since the last one, so a project without Android
//! modules never reads a file.

use crate::android_attrs::{self, Attrs, Context};
use crate::gradle::ReportedProject;
use ide_core::{CancellationToken, IdeError, IdeResult, Pos, Range};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

/// Generated or huge files are not resources anyone navigates.
const MAX_FILE: u64 = 2 * 1024 * 1024;

/// Folder prefixes of `res/` whose files are resources themselves.
const FILE_TYPES: &[&str] = &[
    "anim",
    "animator",
    "color",
    "drawable",
    "font",
    "interpolator",
    "layout",
    "menu",
    "mipmap",
    "navigation",
    "raw",
    "transition",
    "xml",
];
/// Types only `values/` files declare (on top of the ones above).
const VALUE_TYPES: &[&str] =
    &["array", "attr", "bool", "dimen", "fraction", "id", "integer", "plurals", "string", "style", "styleable"];

fn known_type(kind: &str) -> bool {
    FILE_TYPES.contains(&kind) || VALUE_TYPES.contains(&kind)
}

/// One Android module's folders, over all of its source sets.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ResourceModule {
    pub dir: PathBuf,
    /// The compile platform's folder name (`android-36`).
    pub platform: Option<String>,
    /// `main` first.
    pub res: Vec<PathBuf>,
    pub manifests: Vec<PathBuf>,
    /// Java and Kotlin folders.
    pub src: Vec<PathBuf>,
}

/// The Android modules among `projects`; empty for a project without Android.
pub fn modules(projects: &[ReportedProject]) -> Vec<ResourceModule> {
    projects
        .iter()
        .filter_map(|p| {
            let android = p.android.as_ref()?;
            let mut sets: Vec<_> = android.source_sets.iter().collect();
            sets.sort_by_key(|s| s.name != "main");
            let mut module = ResourceModule {
                dir: PathBuf::from(&p.dir),
                platform: android.compile_sdk.as_deref().map(crate::android::platform_dir),
                ..Default::default()
            };
            let push = |list: &mut Vec<PathBuf>, path: &str| {
                let path = PathBuf::from(path);
                if !list.contains(&path) {
                    list.push(path);
                }
            };
            for set in sets {
                set.res.iter().for_each(|d| push(&mut module.res, d));
                set.src.iter().for_each(|d| push(&mut module.src, d));
                set.manifest.iter().for_each(|m| push(&mut module.manifests, m));
            }
            Some(module)
        })
        .collect()
}

/// What a file is to the resource system.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileKind {
    /// Kotlin or Java.
    Code { kotlin: bool },
    /// XML in a `values*` folder.
    Values,
    /// Any other XML under `res/`, and manifests.
    Xml,
    /// A file that is a resource but holds no references (`.png`, `.ttf`, …).
    Binary,
}

impl ResourceModule {
    /// How `path` is read, when it belongs to this module.
    pub fn file_kind(&self, path: &Path) -> Option<FileKind> {
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or_default();
        if self.manifests.iter().any(|m| m == path) {
            return Some(FileKind::Xml);
        }
        if self.res.iter().any(|d| path.starts_with(d)) {
            let folder = path.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()).unwrap_or_default();
            return Some(match ext {
                "xml" if folder == "values" || folder.starts_with("values-") => FileKind::Values,
                "xml" => FileKind::Xml,
                _ => FileKind::Binary,
            });
        }
        match ext {
            "kt" | "java" if self.src.iter().any(|d| path.starts_with(d)) => {
                Some(FileKind::Code { kotlin: ext == "kt" })
            }
            _ => None,
        }
    }
}

/// A definition or a use of `R.<kind>.<name>`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Item {
    pub kind: String,
    /// As `R` names it: `.` and `-` are `_`.
    pub name: String,
    /// Where to jump to.
    pub range: Range,
    /// Where the caret counts as on it (`R.string.` included).
    pub span: Range,
    /// What a `values/` file declares a string or color to be.
    pub value: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FileItems {
    pub defs: Vec<Item>,
    pub refs: Vec<Item>,
}

fn normalize(name: &str) -> String {
    name.replace(['.', '-'], "_")
}

/// Byte offsets → 0-based line and UTF-16 column.
struct Lines<'a> {
    text: &'a str,
    starts: Vec<usize>,
}

impl<'a> Lines<'a> {
    fn new(text: &'a str) -> Self {
        let starts = std::iter::once(0).chain(text.match_indices('\n').map(|(i, _)| i + 1)).collect();
        Self { text, starts }
    }

    fn pos(&self, offset: usize) -> Pos {
        let line = self.starts.partition_point(|&s| s <= offset) - 1;
        let col = self.text[self.starts[line]..offset].encode_utf16().count();
        Pos::new(line as u32, col as u32)
    }

    fn range(&self, start: usize, end: usize) -> Range {
        Range::new(self.pos(start), self.pos(end))
    }
}

/// The items of `path` as `kind` reads it; `text` is unused for binary files.
pub fn parse(path: &Path, kind: FileKind, text: &str) -> FileItems {
    let mut items = FileItems::default();
    // A file under `res/<type>[-qualifiers]/` defines the resource named after it.
    if matches!(kind, FileKind::Xml | FileKind::Binary)
        && let (Some(folder), Some(file)) = (
            path.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()),
            path.file_name().and_then(|n| n.to_str()),
        )
    {
        let file_type = folder.split('-').next().unwrap_or_default();
        let name = file.split('.').next().unwrap_or_default();
        if FILE_TYPES.contains(&file_type) && !name.is_empty() {
            items.defs.push(Item {
                kind: file_type.to_owned(),
                name: name.to_owned(),
                range: Range::default(),
                span: Range::default(),
                value: None,
            });
        }
    }
    match kind {
        FileKind::Code { kotlin } => parse_code(text, kotlin, &mut items),
        FileKind::Values | FileKind::Xml => parse_xml(text, kind == FileKind::Values, &mut items),
        FileKind::Binary => {}
    }
    items
}

/// Replaces `text[from..to]` with spaces, keeping line breaks and byte offsets.
fn blank(bytes: &mut [u8], from: usize, to: usize) {
    for b in &mut bytes[from..to] {
        if *b != b'\n' && *b != b'\r' {
            *b = b' ';
        }
    }
}

fn without_xml_comments(text: &str) -> String {
    let mut bytes = text.as_bytes().to_vec();
    for (open, close) in [("<!--", "-->"), ("<![CDATA[", "]]>")] {
        let mut from = 0;
        while let Some(start) = std::str::from_utf8(&bytes[from..]).ok().and_then(|s| s.find(open)) {
            let start = from + start;
            let end = std::str::from_utf8(&bytes[start + open.len()..])
                .ok()
                .and_then(|s| s.find(close))
                .map_or(bytes.len(), |i| start + open.len() + i + close.len());
            blank(&mut bytes, start, end);
            from = end;
        }
    }
    String::from_utf8(bytes).unwrap_or_default()
}

fn is_name_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-') || b >= 0x80
}

fn take_while(bytes: &[u8], mut at: usize, keep: impl Fn(u8) -> bool) -> usize {
    while at < bytes.len() && keep(bytes[at]) {
        at += 1;
    }
    at
}

/// A scanner rather than an XML parser: a file being typed is rarely well formed.
fn parse_xml(original: &str, values: bool, items: &mut FileItems) {
    let text = original;
    let text = without_xml_comments(text);
    let lines = Lines::new(&text);
    let bytes = text.as_bytes();

    // `@type/name`, `@+id/name`, `@pkg:type/name`, `?attr/name`, `?name`, in attributes or text.
    for (at, &sigil) in bytes.iter().enumerate() {
        if !(sigil == b'@' || sigil == b'?') || at == 0 || !matches!(bytes[at - 1], b'"' | b'\'' | b'>') {
            continue;
        }
        let declares = sigil == b'@' && bytes.get(at + 1) == Some(&b'+');
        let start = at + 1 + usize::from(declares);
        let end = take_while(bytes, start, |b| is_name_byte(b) || matches!(b, b'/' | b':'));
        let mut body = &text[start..end];
        if let Some((package, rest)) = body.split_once(':') {
            // Framework and design-time resources are not the project's.
            if matches!(package, "android" | "tools") {
                continue;
            }
            body = rest;
        }
        let (kind, name) = match body.split_once('/') {
            Some((kind, name)) => (kind, name),
            None if sigil == b'?' => ("attr", body),
            None => continue,
        };
        if !known_type(kind) || name.is_empty() || name.contains(['/', ':']) {
            continue;
        }
        let range = lines.range(at, end);
        let item = Item { kind: kind.to_owned(), name: normalize(name), range, span: range, value: None };
        if declares { items.defs.push(item) } else { items.refs.push(item) }
    }

    if !values {
        return;
    }
    let mut at = 0;
    while let Some(open) = text[at..].find('<').map(|i| at + i) {
        let name_end = take_while(bytes, open + 1, |b| is_name_byte(b) || b == b':');
        let tag = &text[open + 1..name_end];
        at = open + 1;
        if tag.is_empty() {
            continue;
        }
        // `name="value"` pairs up to the tag's `>`, with the offset of each value.
        let mut attrs: Vec<(&str, usize, &str)> = Vec::new();
        let mut i = name_end;
        loop {
            i = take_while(bytes, i, |b| b.is_ascii_whitespace());
            let key_end = take_while(bytes, i, |b| is_name_byte(b) || b == b':');
            if key_end == i {
                break;
            }
            let key = &text[i..key_end];
            i = take_while(bytes, key_end, |b| b.is_ascii_whitespace() || b == b'=');
            let Some(&quote @ (b'"' | b'\'')) = bytes.get(i) else { break };
            let value = i + 1;
            let value_end = take_while(bytes, value, |b| b != quote && b != b'<');
            attrs.push((key, value, &text[value..value_end]));
            i = (value_end + 1).min(bytes.len());
        }
        let attr = |key: &str| attrs.iter().find(|a| a.0 == key);
        // `<style name="B" parent="A">` uses `R.style.A`.
        if tag == "style"
            && let Some(&(_, start, parent)) = attr("parent")
            && !parent.is_empty()
            && !parent.starts_with(['@', '?'])
            && !parent.contains(':')
        {
            let range = lines.range(start, start + parent.len());
            items.refs.push(Item { kind: "style".into(), name: normalize(parent), range, span: range, value: None });
        }
        let kind = match tag {
            "string" | "color" | "dimen" | "bool" | "integer" | "style" | "plurals" | "drawable" | "fraction"
            | "attr" => tag,
            "string-array" | "integer-array" | "array" => "array",
            "declare-styleable" => "styleable",
            "item" => match attr("type") {
                Some(&(_, _, kind)) if known_type(kind) => kind,
                _ => continue,
            },
            _ => continue,
        };
        let Some(&(_, start, name)) = attr("name") else { continue };
        // `<attr name="android:text"/>` in a styleable names a framework attribute.
        if name.is_empty() || name.contains(':') {
            continue;
        }
        let range = lines.range(start, start + name.len());
        let value = matches!(kind, "string" | "color").then(|| element_text(original, &text, i, tag)).flatten();
        items.defs.push(Item { kind: kind.to_owned(), name: normalize(name), range, span: range, value });
    }
}

/// The text of the element `tag` whose attributes end at `from`, as Android reads it. `blanked` has
/// comments and CDATA blanked out, so the closing tag is found outside them.
fn element_text(original: &str, blanked: &str, from: usize, tag: &str) -> Option<String> {
    let open = from + blanked[from..].find('>')?;
    if blanked[..open].ends_with('/') {
        return None;
    }
    let close = open + blanked[open..].find(&format!("</{tag}"))?;
    let mut raw = original[open + 1..close].to_owned();
    while let Some(start) = raw.find("<!--") {
        let end = raw[start..].find("-->").map_or(raw.len(), |i| start + i + 3);
        raw.replace_range(start..end, "");
    }
    let raw = raw.replace("<![CDATA[", "").replace("]]>", "");
    // Markup (`<b>`, `<xliff:g>`) is not part of the text.
    let mut plain = String::new();
    let mut in_tag = false;
    for c in raw.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            c if !in_tag => plain.push(c),
            _ => {}
        }
    }
    let plain = [("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&apos;", "'"), ("&amp;", "&")]
        .iter()
        .fold(plain, |s, (from, to)| s.replace(from, to))
        .replace("\\n", " ");
    let plain = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    let plain = plain.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(&plain);
    // `\'`, `\"`, `\@`: the escaped character.
    let mut out = String::new();
    let mut chars = plain.chars();
    while let Some(c) = chars.next() {
        out.extend(if c == '\\' { chars.next() } else { Some(c) });
    }
    Some(out)
}

/// Blanks comments and literal text of Kotlin / Java, keeping `${…}` of Kotlin templates.
fn code_only(text: &str, kotlin: bool) -> Vec<u8> {
    #[derive(Clone, Copy)]
    enum In {
        /// Code, with the depth of `{` since the template that opened it.
        Code(u32),
        Str {
            raw: bool,
        },
    }
    let src = text.as_bytes();
    let mut out = src.to_vec();
    let mut stack = vec![In::Code(0)];
    let mut i = 0;
    while i < src.len() {
        let rest = &src[i..];
        match *stack.last().unwrap_or(&In::Code(0)) {
            In::Str { raw } => {
                if rest.starts_with(if raw { b"\"\"\"" } else { b"\"" }) {
                    i += if raw { 3 } else { 1 };
                    stack.pop();
                    continue;
                }
                if kotlin && rest.starts_with(b"${") {
                    stack.push(In::Code(0));
                    i += 2;
                    continue;
                }
                // An unterminated string ends with its line.
                if !raw && src[i] == b'\n' {
                    stack.pop();
                    continue;
                }
                let step = if !raw && src[i] == b'\\' { 2 } else { 1 };
                let end = (i + step).min(src.len());
                blank(&mut out, i, end);
                i = end;
            }
            In::Code(depth) => {
                if rest.starts_with(b"//") {
                    let end = take_while(src, i, |b| b != b'\n');
                    blank(&mut out, i, end);
                    i = end;
                } else if rest.starts_with(b"/*") {
                    // Kotlin's block comments nest.
                    let (mut j, mut open) = (i + 2, 1u32);
                    while j < src.len() && open > 0 {
                        if src[j..].starts_with(b"*/") {
                            (open, j) = (open - 1, j + 2);
                        } else if kotlin && src[j..].starts_with(b"/*") {
                            (open, j) = (open + 1, j + 2);
                        } else {
                            j += 1;
                        }
                    }
                    blank(&mut out, i, j);
                    i = j;
                } else if rest.starts_with(b"\"\"\"") {
                    stack.push(In::Str { raw: true });
                    i += 3;
                } else if src[i] == b'"' {
                    stack.push(In::Str { raw: false });
                    i += 1;
                } else if src[i] == b'\'' {
                    let mut j = i + 1;
                    while j < src.len() && !matches!(src[j], b'\'' | b'\n') {
                        j += if src[j] == b'\\' { 2 } else { 1 };
                    }
                    let end = j.min(src.len());
                    blank(&mut out, i + 1, end);
                    i = end + 1;
                } else {
                    if src[i] == b'{' {
                        *stack.last_mut().expect("in code") = In::Code(depth + 1);
                    } else if src[i] == b'}' {
                        if depth == 0 && stack.len() > 1 {
                            stack.pop();
                        } else {
                            *stack.last_mut().expect("in code") = In::Code(depth.saturating_sub(1));
                        }
                    }
                    i += 1;
                }
            }
        }
    }
    out
}

fn parse_code(text: &str, kotlin: bool, items: &mut FileItems) {
    let code = String::from_utf8_lossy(&code_only(text, kotlin)).into_owned();
    if code.len() != text.len() {
        return;
    }
    // The names this file calls a project's `R` by, and whether `R` is the framework's.
    let mut names = vec!["R".to_owned()];
    let mut framework = false;
    for line in code.lines() {
        let mut words = line.trim().trim_end_matches(';').split_whitespace();
        if words.next() != Some("import") {
            continue;
        }
        match (words.next(), words.next(), words.next()) {
            (Some("android.R"), None, _) => framework = true,
            (Some(path), Some("as"), Some(alias)) if path.ends_with(".R") && path != "android.R" => {
                names.push(alias.to_owned());
            }
            _ => {}
        }
    }
    let lines = Lines::new(text);
    let bytes = code.as_bytes();
    let ident = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$') || b >= 0x80;
    let skip = |i: usize| take_while(bytes, i, |b| b.is_ascii_whitespace());
    // The next `.name`: its start and end.
    let member = |i: usize| {
        let dot = skip(i);
        if bytes.get(dot) != Some(&b'.') {
            return None;
        }
        let start = skip(dot + 1);
        let end = take_while(bytes, start, ident);
        (end > start).then_some((start, end))
    };
    let mut i = 0;
    while i < bytes.len() {
        if !ident(bytes[i]) {
            i += 1;
            continue;
        }
        let (start, end) = (i, take_while(bytes, i, ident));
        i = end;
        if !names.iter().any(|n| n == &code[start..end]) {
            continue;
        }
        let before = code[..start].trim_end();
        match before.strip_suffix('.').map(str::trim_end) {
            Some(qualifier) if qualifier.ends_with("android") => continue,
            None if framework && &code[start..end] == "R" => continue,
            _ => {}
        }
        let Some((kind_start, kind_end)) = member(end) else { continue };
        let kind = &code[kind_start..kind_end];
        if !known_type(kind) {
            continue;
        }
        let Some((name_start, name_end)) = member(kind_end) else { continue };
        items.refs.push(Item {
            kind: kind.to_owned(),
            name: code[name_start..name_end].to_owned(),
            range: lines.range(name_start, name_end),
            span: lines.range(start, name_end),
            value: None,
        });
    }
}

fn contains(range: Range, pos: Pos) -> bool {
    range != Range::default()
        && (range.start.line, range.start.col) <= (pos.line, pos.col)
        && (pos.line, pos.col) <= (range.end.line, range.end.col)
}

/// The resource under the caret.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub kind: String,
    pub name: String,
    /// The declaration under the caret, when it is one rather than a use.
    pub declaration: Option<Item>,
}

pub fn target_at(items: &FileItems, pos: Pos) -> Option<Target> {
    let hit = |list: &[Item]| list.iter().find(|i| contains(i.span, pos)).cloned();
    if let Some(def) = hit(&items.defs) {
        return Some(Target { kind: def.kind.clone(), name: def.name.clone(), declaration: Some(def) });
    }
    hit(&items.refs).map(|r| Target { kind: r.kind, name: r.name, declaration: None })
}

#[derive(Clone, Debug)]
struct Cached {
    stamp: (Option<SystemTime>, u64),
    items: Arc<FileItems>,
}

/// Parsed files of one project, kept between queries.
#[derive(Debug, Default)]
pub struct ResourceIndex {
    files: HashMap<PathBuf, Cached>,
    /// Files parsed so far (tests check that unchanged files are not parsed again).
    pub parsed: usize,
    /// The platforms' `attrs.xml`, by the file read.
    attrs: HashMap<PathBuf, Arc<Attrs>>,
}

/// A file of module `module` and what it holds.
#[derive(Clone, Debug)]
pub struct IndexedFile {
    pub module: usize,
    pub path: PathBuf,
    pub items: Arc<FileItems>,
}

fn walk(dir: &Path, cancel: &CancellationToken, files: &mut Vec<PathBuf>) -> IdeResult<()> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return Ok(()) };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for entry in entries {
        // Symlinked folders are not followed: they can loop.
        match entry.file_type() {
            Ok(t) if t.is_dir() => walk(&entry.path(), cancel, files)?,
            Ok(_) => files.push(entry.path()),
            Err(_) => {}
        }
    }
    Ok(())
}

impl ResourceIndex {
    /// The attributes of the platform installed at `platform` (`<sdk>/platforms/android-36`),
    /// those of manifests when `manifest`; `None` when the platform is not installed.
    pub fn attrs(&mut self, platform: &Path, manifest: bool) -> Option<Arc<Attrs>> {
        let file = if manifest { "attrs_manifest.xml" } else { "attrs.xml" };
        let path = platform.join("data/res/values").join(file);
        if let Some(cached) = self.attrs.get(&path) {
            return Some(cached.clone());
        }
        let mut attrs = Attrs::default();
        attrs.read(&std::fs::read_to_string(&path).ok()?);
        let attrs = Arc::new(attrs);
        self.attrs.insert(path, attrs.clone());
        Some(attrs)
    }

    /// Every resource file and source file of `modules`, `code` leaving the sources out when unset.
    /// `open` gives the text of a file the editor holds, which wins over the disk.
    pub fn scan(
        &mut self,
        modules: &[ResourceModule],
        code: bool,
        open: &dyn Fn(&Path) -> Option<String>,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<IndexedFile>> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for (module, m) in modules.iter().enumerate() {
            let mut paths = Vec::new();
            for dir in &m.res {
                walk(dir, cancel, &mut paths)?;
            }
            paths.extend(m.manifests.iter().cloned());
            if code {
                for dir in &m.src {
                    walk(dir, cancel, &mut paths)?;
                }
            }
            for path in paths {
                if cancel.is_cancelled() {
                    return Err(IdeError::cancelled());
                }
                let Some(kind) = m.file_kind(&path) else { continue };
                if !seen.insert(path.clone()) {
                    continue;
                }
                if let Some(items) = self.items(&path, kind, open) {
                    out.push(IndexedFile { module, path, items });
                }
            }
        }
        // Deleted files leave the cache with the next full scan.
        if code {
            self.files.retain(|path, _| seen.contains(path));
        }
        Ok(out)
    }

    fn items(&mut self, path: &Path, kind: FileKind, open: &dyn Fn(&Path) -> Option<String>) -> Option<Arc<FileItems>> {
        if kind != FileKind::Binary
            && let Some(text) = open(path)
        {
            self.files.remove(path);
            return Some(Arc::new(parse(path, kind, &text)));
        }
        let meta = std::fs::metadata(path).ok()?;
        let stamp = (meta.modified().ok(), meta.len());
        if let Some(cached) = self.files.get(path)
            && cached.stamp == stamp
        {
            return Some(cached.items.clone());
        }
        let text = if kind == FileKind::Binary || meta.len() > MAX_FILE {
            String::new()
        } else {
            String::from_utf8_lossy(&std::fs::read(path).ok()?).replace("\r\n", "\n")
        };
        let items = Arc::new(parse(path, kind, &text));
        self.parsed += 1;
        self.files.insert(path.to_path_buf(), Cached { stamp, items: items.clone() });
        Some(items)
    }
}

/// The module `path` is in: the innermost one.
pub fn module_of(modules: &[ResourceModule], path: &Path) -> Option<usize> {
    modules
        .iter()
        .enumerate()
        .filter(|(_, m)| m.file_kind(path).is_some() || path.starts_with(&m.dir))
        .max_by_key(|(_, m)| m.dir.as_os_str().len())
        .map(|(i, _)| i)
}

type Found = Vec<(PathBuf, Range)>;

/// Where `target`, used in `from`, is declared: in the module of `from`, else in any module
/// (a library's resource). Unqualified `values/` and `main` come first.
pub fn definitions(modules: &[ResourceModule], files: &[IndexedFile], from: &Path, target: &Target) -> Found {
    declarations(modules, files, from, &target.kind, &target.name)
        .into_iter()
        .map(|(f, d)| (f.path.clone(), d.range))
        .collect()
}

fn declarations<'a>(
    modules: &[ResourceModule],
    files: &'a [IndexedFile],
    from: &Path,
    kind: &str,
    name: &str,
) -> Vec<(&'a IndexedFile, &'a Item)> {
    let matches = |i: &&Item| i.kind == kind && i.name == name;
    let all: Vec<(&IndexedFile, &Item)> =
        files.iter().flat_map(|f| f.items.defs.iter().filter(matches).map(move |d| (f, d))).collect();
    let own = module_of(modules, from);
    let in_own = all.iter().any(|(f, _)| Some(f.module) == own);
    let mut found: Vec<_> = all.into_iter().filter(|(f, _)| !in_own || Some(f.module) == own).collect();
    // Stable: `scan` already lists `main` before the other source sets.
    found.sort_by_key(|(f, _)| {
        f.path.parent().and_then(|p| p.file_name()).is_some_and(|n| n.to_string_lossy().contains('-'))
    });
    found
}

/// The value `@kind/name` stands for in `from`, following aliases.
fn value_of(modules: &[ResourceModule], files: &[IndexedFile], from: &Path, kind: &str, name: &str) -> Option<String> {
    let mut name = name.to_owned();
    let alias = format!("@{kind}/");
    // A few hops: aliases may loop.
    for _ in 0..5 {
        let value = declarations(modules, files, from, kind, &name).into_iter().find_map(|(_, d)| d.value.clone())?;
        match value.strip_prefix(&alias) {
            Some(next) => name = normalize(next),
            None => return Some(value),
        }
    }
    None
}

/// `#RGB`, `#ARGB`, `#RRGGBB` or `#AARRGGBB` as red, green, blue, alpha.
pub fn parse_color(value: &str) -> Option<[f32; 4]> {
    let hex = value.strip_prefix('#')?;
    if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let digits: Vec<u8> = match hex.len() {
        3 | 4 => hex.chars().filter_map(|c| c.to_digit(16)).map(|d| d as u8 * 17).collect(),
        6 | 8 => (0..hex.len()).step_by(2).filter_map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok()).collect(),
        _ => return None,
    };
    let channel = |i: usize| f32::from(digits[i]) / 255.0;
    let (alpha, rgb) = if digits.len() == 4 { (channel(0), 1) } else { (1.0, 0) };
    Some([channel(rgb), channel(rgb + 1), channel(rgb + 2), alpha])
}

/// Whether `items` has a use or a value of a resource of `kind`, worth scanning the project for.
pub fn mentions(items: &FileItems, kind: &str) -> bool {
    items.refs.iter().any(|r| r.kind == kind) || items.defs.iter().any(|d| d.kind == kind && d.value.is_some())
}

/// The colors of a file's uses and declarations of color resources.
pub fn colors(
    modules: &[ResourceModule],
    files: &[IndexedFile],
    from: &Path,
    items: &FileItems,
) -> Vec<(Range, [f32; 4])> {
    let uses = items
        .refs
        .iter()
        .filter(|r| r.kind == "color")
        .filter_map(|r| Some((r.range, value_of(modules, files, from, "color", &r.name)?)));
    // An alias (`>@color/x<`) is a use already: only literals are read off a declaration.
    let declared = items.defs.iter().filter(|d| d.kind == "color").filter_map(|d| Some((d.range, d.value.clone()?)));
    let mut found: Vec<_> =
        uses.chain(declared).filter_map(|(range, value)| Some((range, parse_color(&value)?))).collect();
    // The editor's gutter takes its markers in document order.
    found.sort_by_key(|(range, _)| (range.start.line, range.start.col));
    found
}

/// The text of every string resource used within the lines of `range`, at the use's end.
pub fn string_hints(
    modules: &[ResourceModule],
    files: &[IndexedFile],
    from: &Path,
    items: &FileItems,
    range: Range,
) -> Vec<(Pos, String)> {
    items
        .refs
        .iter()
        .filter(|r| r.kind == "string" && (range.start.line..=range.end.line).contains(&r.span.end.line))
        .filter_map(|r| Some((r.span.end, value_of(modules, files, from, "string", &r.name)?)))
        .collect()
}

/// What a ViewBinding reference under the caret names: the binding classes it may be of, and the
/// view's field when it is one rather than the class.
#[derive(Debug, PartialEq, Eq)]
pub struct Binding {
    pub classes: Vec<String>,
    pub member: Option<String>,
}

/// `ActivityMainBinding`, or `binding.titleText` with `binding` declared as one in this file.
pub fn binding_at(text: &str, kotlin: bool, pos: Pos) -> Option<Binding> {
    // No binding class in the file: not worth reading further.
    if !text.contains("Binding") {
        return None;
    }
    let code = String::from_utf8_lossy(&code_only(text, kotlin)).into_owned();
    let line = code.split('\n').nth(pos.line as usize)?;
    let ident = |c: char| c.is_alphanumeric() || c == '_';
    let mut units = 0;
    let col = line
        .char_indices()
        .find(|(_, c)| {
            units += c.len_utf16() as u32;
            units > pos.col
        })
        .map_or(line.len(), |(i, _)| i);
    let start = line[..col].rfind(|c| !ident(c)).map_or(0, |i| i + line[i..].chars().next().map_or(1, char::len_utf8));
    let end = line[col..].find(|c| !ident(c)).map_or(line.len(), |i| col + i);
    let word = &line[start..end];
    let is_class = |w: &str| w.len() > "Binding".len() && w.ends_with("Binding") && w.starts_with(char::is_uppercase);
    if is_class(word) {
        return Some(Binding { classes: vec![word.to_owned()], member: None });
    }
    let before = line[..start].trim_end().strip_suffix('.')?.trim_end_matches(['?', '!']).trim_end();
    let receiver = &before[before.rfind(|c| !ident(c)).map_or(0, |i| i + 1)..];
    if word.is_empty() || receiver.is_empty() {
        return None;
    }
    let words: Vec<&str> = code.split(|c| !ident(c)).filter(|w| !w.is_empty()).collect();
    // `binding: XBinding`, `binding = XBinding.inflate(…)`, `by lazy { XBinding… }`, `XBinding binding`.
    let mut classes: Vec<String> = Vec::new();
    for (i, _) in words.iter().enumerate().filter(|(_, w)| **w == receiver) {
        let next = words[i + 1..].iter().take(4).find(|w| is_class(w) || matches!(**w, "val" | "var" | "fun"));
        let previous = i.checked_sub(1).map(|p| words[p]);
        for class in next.copied().into_iter().chain(previous).filter(|w| is_class(w)) {
            if !classes.iter().any(|c| c == class) {
                classes.push(class.to_owned());
            }
        }
    }
    // A receiver declared elsewhere (a base class): every binding the file names.
    if classes.is_empty() && receiver.to_ascii_lowercase().ends_with("binding") {
        classes = words.iter().filter(|w| is_class(w)).map(|w| (*w).to_owned()).collect();
        classes.sort();
        classes.dedup();
    }
    (!classes.is_empty()).then(|| Binding { classes, member: Some(word.to_owned()) })
}

/// `activity_main` → `ActivityMain`, as ViewBinding names classes and fields.
fn pascal(name: &str) -> String {
    name.split('_')
        .map(|w| {
            let mut c = w.chars();
            c.next().map(|f| f.to_ascii_uppercase()).into_iter().chain(c).collect::<String>()
        })
        .collect()
}

/// The layouts behind a binding, or the ids in them behind one of its fields (`root`: the layouts).
pub fn binding_definitions(modules: &[ResourceModule], files: &[IndexedFile], from: &Path, binding: &Binding) -> Found {
    let mut names: Vec<&str> = files
        .iter()
        .flat_map(|f| f.items.defs.iter())
        .filter(|d| d.kind == "layout" && binding.classes.contains(&format!("{}Binding", pascal(&d.name))))
        .map(|d| d.name.as_str())
        .collect();
    names.sort_unstable();
    names.dedup();
    let layouts: Vec<_> = names.iter().flat_map(|n| declarations(modules, files, from, "layout", n)).collect();
    match binding.member.as_deref() {
        None | Some("root") => layouts.iter().map(|(f, d)| (f.path.clone(), d.range)).collect(),
        Some(member) => layouts
            .iter()
            .flat_map(|(f, _)| {
                f.items
                    .defs
                    .iter()
                    .filter(|d| {
                        let field = pascal(&d.name);
                        let mut c = field.chars();
                        d.kind == "id"
                            && c.next().map(|h| h.to_ascii_lowercase()).into_iter().chain(c).eq(member.chars())
                    })
                    .map(|d| (f.path.clone(), d.range))
            })
            .collect(),
    }
}

/// One `android:` completion: what is listed, the snippet inserted, and whether it suits the tag.
#[derive(Debug, PartialEq, Eq)]
pub struct AttrCompletion {
    pub label: String,
    pub insert: String,
    pub preferred: bool,
}

/// The column (UTF-16) on the caret's line where the replacement starts, and the completions of an
/// attribute name or value of `android:` there. `before` is the text up to the caret.
pub fn attr_completions(attrs: &Attrs, manifest: bool, before: &str) -> Option<(u32, Vec<AttrCompletion>)> {
    let column = |typed: &str| {
        let line = &before[before.rfind('\n').map_or(0, |i| i + 1)..];
        line[..line.len() - typed.len()].encode_utf16().count() as u32
    };
    match android_attrs::context(before)? {
        Context::Name { tag, parent, typed, present } => {
            // `app:` and `tools:` attributes are not the platform's.
            if !"android:".starts_with(typed) && !typed.starts_with("android:") {
                return None;
            }
            let found = attrs
                .attrs
                .keys()
                .map(|name| (format!("android:{name}"), name))
                .filter(|(label, _)| !present.contains(label.as_str()))
                .map(|(label, name)| AttrCompletion {
                    insert: format!("{label}=\"$0\""),
                    preferred: android_attrs::fits(attrs, tag, parent, manifest, name),
                    label,
                })
                .collect();
            Some((column(typed), found))
        }
        Context::Value { attr, typed } => {
            let attr = attrs.attrs.get(attr)?;
            let boolean = attr.boolean.then_some(["true", "false"]).into_iter().flatten();
            let found: Vec<_> = attr
                .values
                .iter()
                .map(String::as_str)
                .chain(boolean)
                .map(|v| AttrCompletion { label: v.to_owned(), insert: v.to_owned(), preferred: true })
                .collect();
            // `@…` and `?…` are references, completed from the project's resources.
            (!found.is_empty() && !typed.starts_with(['@', '?'])).then(|| (column(typed), found))
        }
    }
}

/// Uses of `target` in the module of `from` and in the modules that do not declare a resource of
/// the same name themselves; with `declarations`, those that declare it come first.
pub fn references(
    modules: &[ResourceModule],
    files: &[IndexedFile],
    from: &Path,
    target: &Target,
    declarations: bool,
) -> Found {
    let matches = |i: &&Item| i.kind == target.kind && i.name == target.name;
    let declaring: HashSet<usize> =
        files.iter().filter(|f| f.items.defs.iter().any(|d| matches(&d))).map(|f| f.module).collect();
    let own = module_of(modules, from);
    // The module whose resource this is: the caret's own when it declares one.
    let shadowed = |module: usize| match own {
        Some(own) if declaring.contains(&own) => module != own && declaring.contains(&module),
        _ => false,
    };
    let mut found = Vec::new();
    for f in files.iter().filter(|f| !shadowed(f.module)) {
        if declarations {
            found.extend(f.items.defs.iter().filter(matches).map(|d| (f.path.clone(), d.range)));
        }
        found.extend(f.items.refs.iter().filter(matches).map(|r| (f.path.clone(), r.range)));
    }
    found
}

/// What completes `@…` before the caret: the column of the `@` (UTF-16) and `(label, detail)`
/// of every declared resource, the module of `from` first.
pub fn completions(
    modules: &[ResourceModule],
    files: &[IndexedFile],
    from: &Path,
    line_before: &str,
) -> Option<(u32, Vec<(String, String)>)> {
    let at = line_before.rfind('@')?;
    let typed = &line_before[at + 1..];
    if !typed.bytes().all(|b| is_name_byte(b) || matches!(b, b'/' | b'+'))
        || !line_before[..at].ends_with(['"', '\'', '>'])
    {
        return None;
    }
    // `@+…` declares a new id: nothing to offer.
    if typed.starts_with('+') {
        return None;
    }
    // `@string/gr` lists strings only: the editor filters on the word after the `/`.
    let typed_type = typed.rsplit(':').next().and_then(|t| t.split_once('/')).map(|(kind, _)| kind);
    let own = module_of(modules, from);
    let mut defs: Vec<(bool, String, String)> = Vec::new();
    for f in files {
        let folder = f.path.parent().and_then(|p| p.file_name()).unwrap_or_default().to_string_lossy();
        let file = f.path.file_name().unwrap_or_default().to_string_lossy();
        for d in f
            .items
            .defs
            .iter()
            .filter(|d| d.kind != "styleable" && d.kind != "attr" && typed_type.is_none_or(|kind| kind == d.kind))
        {
            defs.push((Some(f.module) != own, format!("@{}/{}", d.kind, d.name), format!("{folder}/{file}")));
        }
    }
    defs.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    let mut seen = HashSet::new();
    let items = defs.into_iter().filter(|d| seen.insert(d.1.clone())).map(|d| (d.1, d.2)).collect();
    Some((line_before[..at].encode_utf16().count() as u32, items))
}

#[cfg(test)]
#[path = "android_resources_tests.rs"]
mod tests;
