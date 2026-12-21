//! Lightweight Kotlin `@Preview` entry detection and Jetpack Compose preview types.
//!
//! Per `OpenIDEA-Android-Preview-Plan-v2.1.md`, Rust performs ONLY a fast, zero-Gradle
//! text check on `.kt` files to decide whether the editor should show the preview entry.
//! The authoritative preview list, Multipreview meta-annotation expansion, `@file:JvmName`
//! FQCN, constant annotation arguments, and `@PreviewParameter` metadata are extracted
//! from compiled `.class` bytecode by `PreviewClassScanner.java`.

use serde::{Deserialize, Serialize};
use specta::Type;
use std::fs::File;
use std::io::Read;
use std::path::Path;

const MAX_SNIFF_BYTES: usize = 512 * 1024;

fn default_neg_one() -> i32 {
    -1
}

fn default_font_scale() -> f32 {
    1.0
}

/// One `@Preview` entry (or Multipreview expansion item) discovered by ASM bytecode scanning.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ComposePreviewItem {
    /// Stable deterministic identifier (`<fqcn>#<method>#<index>`).
    pub id: String,
    /// Real JVM class FQCN (respecting `@file:JvmName` / `@file:JvmMultifileClass`).
    pub fqcn: String,
    /// Composable function name.
    pub method: String,
    /// Human-readable label shown in the preview selector (e.g. `GreetingLightDarkPreview — Dark`).
    pub display_name: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub group: String,
    #[serde(default = "default_neg_one")]
    pub api_level: i32,
    #[serde(default)]
    pub width_dp: Option<u32>,
    #[serde(default)]
    pub height_dp: Option<u32>,
    #[serde(default)]
    pub locale: String,
    #[serde(default = "default_font_scale")]
    pub font_scale: f32,
    #[serde(default)]
    pub show_system_ui: bool,
    #[serde(default)]
    pub show_background: bool,
    #[serde(default)]
    pub background_color: Option<String>,
    #[serde(default)]
    pub ui_mode: i32,
    #[serde(default)]
    pub night: bool,
    #[serde(default)]
    pub device: String,
    #[serde(default = "default_neg_one")]
    pub wallpaper: i32,
    #[serde(default)]
    pub preview_wrapper_provider: Option<String>,
    #[serde(default)]
    pub parameter_provider: Option<String>,
    #[serde(default)]
    pub parameter_limit: Option<i32>,
    #[serde(default)]
    pub parameter_count: u32,
    #[serde(default)]
    pub source_file: Option<String>,
    #[serde(default = "default_neg_one")]
    pub line_number: i32,
}

/// Render parameters forwarded to `Main.java`'s `render_compose` NDJSON request.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ComposeRenderConfig {
    /// `None` renders with `wrap_content` + `RenderingMode.SHRINK`.
    pub width_dp: Option<u32>,
    /// `None` renders with `wrap_content` + `RenderingMode.SHRINK`.
    pub height_dp: Option<u32>,
    pub density: u32,
    pub night: bool,
    pub locale: String,
    pub font_scale: f32,
    pub show_background: bool,
    pub background_color: Option<String>,
    pub show_system_ui: bool,
    pub wallpaper: i32,
    pub device: Option<String>,
    pub theme: Option<String>,
    pub api_level: u32,
    pub preview_wrapper_provider: Option<String>,
    pub parameter_provider: Option<String>,
    pub parameter_provider_index: u32,
}

impl Default for ComposeRenderConfig {
    fn default() -> Self {
        Self {
            width_dp: None,
            height_dp: None,
            density: 420,
            night: false,
            locale: "en-US".into(),
            font_scale: 1.0,
            show_background: true,
            background_color: None,
            show_system_ui: false,
            wallpaper: -1,
            device: None,
            theme: None,
            api_level: 35,
            preview_wrapper_provider: None,
            parameter_provider: None,
            parameter_provider_index: 0,
        }
    }
}

/// Lightweight check whether a `.kt` file likely contains a Jetpack Compose `@Preview`
/// (or Multipreview import / annotation). Reads at most 512 KiB and ignores comments.
pub fn detect_compose_preview_in_file(path: &Path) -> bool {
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("kt")) {
        return false;
    }
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut buf = Vec::new();
    let _ = file.by_ref().take(MAX_SNIFF_BYTES as u64).read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    detect_compose_preview_in_text(&text)
}

/// Lightweight text check on Kotlin source for Compose preview imports or `@Preview*` annotations.
///
/// Ignores `//` line comments and Kotlin nested `/* ... */` block comments.
pub fn detect_compose_preview_in_text(source: &str) -> bool {
    let stripped = strip_kotlin_comments(source);
    if stripped.contains("androidx.compose.ui.tooling.preview")
        || stripped.contains("org.jetbrains.compose.ui.tooling.preview")
    {
        return true;
    }

    let bytes = stripped.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'@' {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
                end += 1;
            }
            if end > start {
                let ident = &stripped[start..end];
                if ident == "Preview"
                    || (ident.starts_with("Preview") && ident != "PreviewParameter" && ident != "PreviewWrapper")
                {
                    return true;
                }
            }
            i = end;
        } else {
            i += 1;
        }
    }
    false
}

/// Extracts the Kotlin `package ...` declaration from source text, or `Some("")` for the default package.
pub fn parse_kotlin_package(source: &str) -> Option<String> {
    let stripped = strip_kotlin_comments(source);
    for line in stripped.lines().take(80) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("@file:") {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("package")
            && rest.starts_with(char::is_whitespace)
        {
            let pkg = rest.trim().split(|c: char| c.is_whitespace() || c == ';').next().unwrap_or("").replace('`', "");
            return Some(pkg);
        }
        if trimmed.starts_with("import ")
            || trimmed.starts_with("class ")
            || trimmed.starts_with("fun ")
            || trimmed.starts_with("object ")
            || trimmed.starts_with('@')
        {
            return Some(String::new());
        }
    }
    None
}

fn strip_kotlin_comments(source: &str) -> String {
    let mut out = String::with_capacity(source.len());
    let bytes = source.as_bytes();
    let mut i = 0;
    let mut block_depth = 0usize;
    let mut in_string = false;

    while i < bytes.len() {
        if block_depth > 0 {
            if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                block_depth += 1;
                i += 2;
            } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                block_depth -= 1;
                i += 2;
            } else {
                if bytes[i] == b'\n' {
                    out.push('\n');
                }
                i += 1;
            }
            continue;
        }

        if in_string {
            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if bytes[i] == b'"' {
                in_string = false;
            } else if bytes[i] == b'\n' {
                out.push('\n');
            }
            i += 1;
            continue;
        }

        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            block_depth = 1;
            i += 2;
            continue;
        }
        if bytes[i] == b'"' {
            in_string = true;
            i += 1;
            continue;
        }

        let ch = source[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Fast, zero-Gradle pure-Rust source scanner for Jetpack Compose `@Preview` functions.
///
/// Mirrors Android Studio's `AnnotationFilePreviewElementFinder` for direct `@Preview`
/// annotations so opening a Kotlin file can list previews instantaneously without waiting
/// for a full module Gradle build. Custom Multipreview meta-annotations defined in other
/// files still expand automatically once compiled `.class` bytecode is available.
pub fn scan_compose_previews_in_source(path: &Path) -> Vec<ComposePreviewItem> {
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("kt")) {
        return Vec::new();
    }
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let mut buf = Vec::new();
    let _ = file.by_ref().take(MAX_SNIFF_BYTES as u64).read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    scan_compose_previews_in_text(&text, path)
}

/// Parses direct `@Preview` annotations from Kotlin source text into [`ComposePreviewItem`]s.
pub fn scan_compose_previews_in_text(source: &str, file_path: &Path) -> Vec<ComposePreviewItem> {
    let package = parse_kotlin_package(source).unwrap_or_default();
    let jvm_name = parse_file_jvm_name(source).unwrap_or_else(|| default_kotlin_file_facade_name(file_path));
    let fqcn = if package.is_empty() { jvm_name } else { format!("{package}.{jvm_name}") };
    let source_file_name = file_path.file_name().map(|n| n.to_string_lossy().into_owned());

    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut line = 1i32;
    let mut brace_depth = 0usize;

    let mut pending_previews: Vec<SourcePreviewSpec> = Vec::new();
    let mut pending_composable = false;

    let mut items = Vec::new();

    while i < len {
        // Skip whitespace while tracking lines.
        if bytes[i].is_ascii_whitespace() {
            if bytes[i] == b'\n' {
                line += 1;
            }
            i += 1;
            continue;
        }
        // Skip line comments.
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Skip nested block comments.
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            let mut depth = 1usize;
            i += 2;
            while i < len && depth > 0 {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    if bytes[i] == b'\n' {
                        line += 1;
                    }
                    i += 1;
                }
            }
            continue;
        }
        // Skip string literals (triple-quoted and regular).
        if bytes[i] == b'"' {
            i = skip_kotlin_string(bytes, i, &mut line);
            continue;
        }
        if bytes[i] == b'\'' {
            i = skip_kotlin_char(bytes, i, &mut line);
            continue;
        }

        // Track top-level vs nested blocks.
        if bytes[i] == b'{' {
            brace_depth += 1;
            pending_previews.clear();
            pending_composable = false;
            i += 1;
            continue;
        }
        if bytes[i] == b'}' {
            brace_depth = brace_depth.saturating_sub(1);
            pending_previews.clear();
            pending_composable = false;
            i += 1;
            continue;
        }

        if brace_depth > 0 {
            i += 1;
            continue;
        }

        // Top-level annotation.
        if bytes[i] == b'@' {
            i += 1;
            let name_start = i;
            while i < len
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'.' || bytes[i] == b':')
            {
                i += 1;
            }
            let ann_name = &source[name_start..i];
            skip_ws_and_comments(bytes, &mut i, &mut line);
            let args_slice = if i < len && bytes[i] == b'(' {
                let args_start = i + 1;
                let args_end = skip_balanced_parens(bytes, &mut i, &mut line);
                Some(&source[args_start..args_end])
            } else {
                None
            };

            if ann_name.starts_with("file:") {
                // File-level annotations do not attach to the next function.
                continue;
            }
            let short = ann_name.rsplit('.').next().unwrap_or(ann_name);
            if short == "Composable" {
                pending_composable = true;
            } else if short == "Preview"
                && (ann_name == "Preview"
                    || ann_name == "androidx.compose.ui.tooling.preview.Preview"
                    || ann_name == "org.jetbrains.compose.ui.tooling.preview.Preview")
            {
                pending_previews.push(parse_source_preview_args(args_slice.unwrap_or("")));
            }
            continue;
        }

        // Top-level identifier / keyword.
        if is_ident_start(bytes[i]) {
            let start = i;
            while i < len && is_ident_continue(bytes[i]) {
                i += 1;
            }
            let word = &source[start..i];
            if matches!(
                word,
                "private"
                    | "internal"
                    | "public"
                    | "protected"
                    | "inline"
                    | "noinline"
                    | "crossinline"
                    | "actual"
                    | "expect"
                    | "suspend"
                    | "tailrec"
                    | "operator"
                    | "infix"
                    | "external"
            ) {
                continue;
            }
            if word == "fun" && pending_composable && !pending_previews.is_empty() {
                let fun_line = line;
                skip_ws_and_comments(bytes, &mut i, &mut line);
                // Optional type parameter list `<T>` before function name.
                if i < len && bytes[i] == b'<' {
                    skip_balanced_angles(bytes, &mut i, &mut line);
                    skip_ws_and_comments(bytes, &mut i, &mut line);
                }
                let fn_name_start = i;
                while i < len && (is_ident_continue(bytes[i]) || bytes[i] == b'`') {
                    i += 1;
                }
                let method = source[fn_name_start..i].replace('`', "");
                skip_ws_and_comments(bytes, &mut i, &mut line);
                let mut param_count = 0u32;
                let mut has_unprovidable_required_param = false;
                if i < len && bytes[i] == b'(' {
                    let p_start = i + 1;
                    let p_end = skip_balanced_parens(bytes, &mut i, &mut line);
                    let params = source[p_start..p_end].trim();
                    if !params.is_empty() {
                        for param in split_top_level_commas(params) {
                            let p = param.trim();
                            if p.is_empty() {
                                continue;
                            }
                            param_count += 1;
                            if !p.contains("@PreviewParameter") && !p.contains('=') {
                                has_unprovidable_required_param = true;
                            }
                        }
                    }
                }
                if !method.is_empty() && !has_unprovidable_required_param {
                    let total = pending_previews.len();
                    for (idx, spec) in pending_previews.iter().enumerate() {
                        let display_name = format_source_display_name(&method, &spec.name, idx, total);
                        items.push(ComposePreviewItem {
                            id: format!("{fqcn}#{method}#{idx}"),
                            fqcn: fqcn.clone(),
                            method: method.clone(),
                            display_name,
                            name: spec.name.clone(),
                            group: spec.group.clone(),
                            api_level: spec.api_level,
                            width_dp: spec.width_dp,
                            height_dp: spec.height_dp,
                            locale: spec.locale.clone(),
                            font_scale: spec.font_scale,
                            show_system_ui: spec.show_system_ui,
                            show_background: spec.show_background,
                            background_color: spec.background_color.clone(),
                            ui_mode: spec.ui_mode,
                            night: spec.night,
                            device: spec.device.clone(),
                            wallpaper: spec.wallpaper,
                            preview_wrapper_provider: None,
                            parameter_provider: None,
                            parameter_limit: None,
                            parameter_count: param_count,
                            source_file: source_file_name.clone(),
                            line_number: fun_line,
                        });
                    }
                }
                pending_previews.clear();
                pending_composable = false;
                continue;
            }
            // Any other top-level declaration resets pending annotations.
            pending_previews.clear();
            pending_composable = false;
            continue;
        }

        i += 1;
    }

    items
}

#[derive(Clone, Debug)]
struct SourcePreviewSpec {
    name: String,
    group: String,
    api_level: i32,
    width_dp: Option<u32>,
    height_dp: Option<u32>,
    locale: String,
    font_scale: f32,
    show_system_ui: bool,
    show_background: bool,
    background_color: Option<String>,
    ui_mode: i32,
    night: bool,
    device: String,
    wallpaper: i32,
}

impl Default for SourcePreviewSpec {
    fn default() -> Self {
        Self {
            name: String::new(),
            group: String::new(),
            api_level: -1,
            width_dp: None,
            height_dp: None,
            locale: String::new(),
            font_scale: 1.0,
            show_system_ui: false,
            show_background: false,
            background_color: None,
            ui_mode: 0,
            night: false,
            device: String::new(),
            wallpaper: -1,
        }
    }
}

fn format_source_display_name(method: &str, preview_name: &str, index: usize, total: usize) -> String {
    let trimmed = preview_name.trim();
    if !trimmed.is_empty() {
        return format!("{method} \u{2014} {trimmed}");
    }
    if total > 1 {
        return format!("{method} ({})", index + 1);
    }
    method.to_owned()
}

fn parse_file_jvm_name(source: &str) -> Option<String> {
    for line in source.lines().take(40) {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("@file:JvmName") {
            let rest = rest.trim_start();
            if let Some(inner) = rest.strip_prefix('(')
                && let Some(end) = inner.find(')')
            {
                let arg = inner[..end].trim();
                if let Some(val) = unquote_kotlin_string(arg)
                    && !val.is_empty()
                {
                    return Some(val);
                }
            }
        }
    }
    None
}

fn default_kotlin_file_facade_name(file_path: &Path) -> String {
    let stem = file_path.file_stem().and_then(|s| s.to_str()).unwrap_or("File");
    let mut sanitized = String::with_capacity(stem.len() + 2);
    for (idx, ch) in stem.chars().enumerate() {
        let mapped = if ch.is_ascii_alphanumeric() || ch == '_' { ch } else { '_' };
        if idx == 0 {
            sanitized.push(mapped.to_ascii_uppercase());
        } else {
            sanitized.push(mapped);
        }
    }
    sanitized.push_str("Kt");
    sanitized
}

fn parse_source_preview_args(args: &str) -> SourcePreviewSpec {
    let mut spec = SourcePreviewSpec::default();
    if args.trim().is_empty() {
        return spec;
    }
    let positional_keys = [
        "name",
        "group",
        "apiLevel",
        "widthDp",
        "heightDp",
        "locale",
        "fontScale",
        "showSystemUi",
        "showBackground",
        "backgroundColor",
        "uiMode",
        "device",
        "wallpaper",
    ];
    for (pos, raw_arg) in split_top_level_commas(args).into_iter().enumerate() {
        let trimmed = raw_arg.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (key, val) = if let Some(eq) = find_top_level_eq(trimmed) {
            (trimmed[..eq].trim(), trimmed[eq + 1..].trim())
        } else if let Some(&k) = positional_keys.get(pos) {
            (k, trimmed)
        } else {
            continue;
        };
        match key {
            "name" => {
                if let Some(s) = unquote_kotlin_string(val) {
                    spec.name = s;
                }
            }
            "group" => {
                if let Some(s) = unquote_kotlin_string(val) {
                    spec.group = s;
                }
            }
            "apiLevel" => {
                if let Some(n) = parse_kotlin_int(val) {
                    spec.api_level = n;
                }
            }
            "widthDp" => {
                if let Some(n) = parse_kotlin_int(val)
                    && n > 0
                {
                    spec.width_dp = Some(n as u32);
                }
            }
            "heightDp" => {
                if let Some(n) = parse_kotlin_int(val)
                    && n > 0
                {
                    spec.height_dp = Some(n as u32);
                }
            }
            "locale" => {
                if let Some(s) = unquote_kotlin_string(val) {
                    spec.locale = s;
                }
            }
            "fontScale" => {
                let cleaned = val.trim_end_matches(['f', 'F']).replace('_', "");
                if let Ok(f) = cleaned.parse::<f32>()
                    && f > 0.0
                {
                    spec.font_scale = f;
                }
            }
            "showSystemUi" => {
                if val == "true" {
                    spec.show_system_ui = true;
                } else if val == "false" {
                    spec.show_system_ui = false;
                }
            }
            "showBackground" => {
                if val == "true" {
                    spec.show_background = true;
                } else if val == "false" {
                    spec.show_background = false;
                }
            }
            "backgroundColor" => {
                if let Some(c) = parse_kotlin_u64(val) {
                    spec.background_color = Some(format!("#{:08X}", (c & 0xFFFF_FFFF) as u32));
                }
            }
            "uiMode" => {
                if let Some(n) = parse_ui_mode(val) {
                    spec.ui_mode = n;
                    spec.night = (n & 0x30) == 0x20;
                }
            }
            "device" => {
                if let Some(s) = unquote_kotlin_string(val) {
                    spec.device = s;
                }
            }
            "wallpaper" => {
                if let Some(n) = parse_kotlin_int(val) {
                    spec.wallpaper = n;
                }
            }
            _ => {}
        }
    }
    spec
}

fn parse_ui_mode(val: &str) -> Option<i32> {
    if let Some(n) = parse_kotlin_int(val) {
        return Some(n);
    }
    if val.contains("UI_MODE_NIGHT_YES") {
        return Some(0x20);
    }
    if val.contains("UI_MODE_NIGHT_NO") {
        return Some(0x10);
    }
    None
}

fn parse_kotlin_int(val: &str) -> Option<i32> {
    let cleaned = val.trim().replace('_', "");
    if let Some(hex) = cleaned.strip_prefix("0x").or_else(|| cleaned.strip_prefix("0X")) {
        return i32::from_str_radix(hex, 16).ok();
    }
    cleaned.parse::<i32>().ok()
}

fn parse_kotlin_u64(val: &str) -> Option<u64> {
    let cleaned = val.trim().trim_end_matches(['l', 'L']).replace('_', "");
    if let Some(hex) = cleaned.strip_prefix("0x").or_else(|| cleaned.strip_prefix("0X")) {
        return u64::from_str_radix(hex, 16).ok();
    }
    cleaned.parse::<u64>().ok()
}

fn unquote_kotlin_string(val: &str) -> Option<String> {
    let v = val.trim();
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        let inner = &v[1..v.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('r') => out.push('\r'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => out.push(other),
                    None => break,
                }
            } else {
                out.push(ch);
            }
        }
        return Some(out);
    }
    None
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn skip_kotlin_string(bytes: &[u8], start: usize, line: &mut i32) -> usize {
    let len = bytes.len();
    if start + 2 < len && bytes[start] == b'"' && bytes[start + 1] == b'"' && bytes[start + 2] == b'"' {
        let mut i = start + 3;
        while i < len {
            if i + 2 < len && bytes[i] == b'"' && bytes[i + 1] == b'"' && bytes[i + 2] == b'"' {
                return i + 3;
            }
            if bytes[i] == b'\n' {
                *line += 1;
            }
            i += 1;
        }
        return len;
    }
    let mut i = start + 1;
    while i < len {
        if bytes[i] == b'\\' && i + 1 < len {
            i += 2;
            continue;
        }
        if bytes[i] == b'"' {
            return i + 1;
        }
        if bytes[i] == b'\n' {
            *line += 1;
        }
        i += 1;
    }
    len
}

fn skip_kotlin_char(bytes: &[u8], start: usize, line: &mut i32) -> usize {
    let len = bytes.len();
    let mut i = start + 1;
    while i < len {
        if bytes[i] == b'\\' && i + 1 < len {
            i += 2;
            continue;
        }
        if bytes[i] == b'\'' {
            return i + 1;
        }
        if bytes[i] == b'\n' {
            *line += 1;
        }
        i += 1;
    }
    len
}

fn skip_ws_and_comments(bytes: &[u8], i: &mut usize, line: &mut i32) {
    let len = bytes.len();
    while *i < len {
        if bytes[*i].is_ascii_whitespace() {
            if bytes[*i] == b'\n' {
                *line += 1;
            }
            *i += 1;
        } else if *i + 1 < len && bytes[*i] == b'/' && bytes[*i + 1] == b'/' {
            while *i < len && bytes[*i] != b'\n' {
                *i += 1;
            }
        } else if *i + 1 < len && bytes[*i] == b'/' && bytes[*i + 1] == b'*' {
            let mut depth = 1usize;
            *i += 2;
            while *i < len && depth > 0 {
                if *i + 1 < len && bytes[*i] == b'/' && bytes[*i + 1] == b'*' {
                    depth += 1;
                    *i += 2;
                } else if *i + 1 < len && bytes[*i] == b'*' && bytes[*i + 1] == b'/' {
                    depth -= 1;
                    *i += 2;
                } else {
                    if bytes[*i] == b'\n' {
                        *line += 1;
                    }
                    *i += 1;
                }
            }
        } else {
            break;
        }
    }
}

fn skip_balanced_parens(bytes: &[u8], i: &mut usize, line: &mut i32) -> usize {
    let len = bytes.len();
    let mut depth = 0usize;
    while *i < len {
        match bytes[*i] {
            b'"' => *i = skip_kotlin_string(bytes, *i, line),
            b'\'' => *i = skip_kotlin_char(bytes, *i, line),
            b'(' => {
                depth += 1;
                *i += 1;
            }
            b')' => {
                depth = depth.saturating_sub(1);
                let end = *i;
                *i += 1;
                if depth == 0 {
                    return end;
                }
            }
            b'\n' => {
                *line += 1;
                *i += 1;
            }
            _ => *i += 1,
        }
    }
    len
}

fn skip_balanced_angles(bytes: &[u8], i: &mut usize, line: &mut i32) {
    let len = bytes.len();
    let mut depth = 0usize;
    while *i < len {
        match bytes[*i] {
            b'<' => {
                depth += 1;
                *i += 1;
            }
            b'>' => {
                depth = depth.saturating_sub(1);
                *i += 1;
                if depth == 0 {
                    return;
                }
            }
            b'\n' => {
                *line += 1;
                *i += 1;
            }
            _ => *i += 1,
        }
    }
}

fn split_top_level_commas(input: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let bytes = input.as_bytes();
    let mut start = 0usize;
    let mut depth = 0usize;
    let mut i = 0usize;
    let mut dummy_line = 1i32;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => i = skip_kotlin_string(bytes, i, &mut dummy_line),
            b'\'' => i = skip_kotlin_char(bytes, i, &mut dummy_line),
            b'(' | b'[' | b'{' => {
                depth += 1;
                i += 1;
            }
            b')' | b']' | b'}' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b',' if depth == 0 => {
                parts.push(&input[start..i]);
                start = i + 1;
                i += 1;
            }
            _ => i += 1,
        }
    }
    if start <= input.len() {
        parts.push(&input[start..]);
    }
    parts
}

fn find_top_level_eq(input: &str) -> Option<usize> {
    let bytes = input.as_bytes();
    let mut depth = 0usize;
    let mut i = 0usize;
    let mut dummy_line = 1i32;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => i = skip_kotlin_string(bytes, i, &mut dummy_line),
            b'\'' => i = skip_kotlin_char(bytes, i, &mut dummy_line),
            b'(' | b'[' | b'{' => {
                depth += 1;
                i += 1;
            }
            b')' | b']' | b'}' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b'=' if depth == 0 => return Some(i),
            _ => i += 1,
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_compose_preview_annotations_and_imports_ignoring_comments() {
        assert!(detect_compose_preview_in_text(
            "package com.example\nimport androidx.compose.ui.tooling.preview.Preview\n@Preview fun Foo() {}"
        ));
        assert!(detect_compose_preview_in_text(
            "package com.example\nimport androidx.compose.ui.tooling.preview.PreviewLightDark\n@PreviewLightDark fun Foo() {}"
        ));
        assert!(detect_compose_preview_in_text("package com.example\n@PreviewCustomTheme\n@Composable fun Foo() {}"));
        // Commented-out annotations or string literals must not trigger false positives.
        assert!(!detect_compose_preview_in_text(
            "package com.example\n// @Preview\n/* /* @PreviewLightDark */ */\nval s = \"@Preview\"\nfun plain() {}"
        ));
        // Plain Kotlin file without previews.
        assert!(!detect_compose_preview_in_text("package com.example\nclass Repository { fun load() = 1 }"));
        // @PreviewParameter alone without a @Preview annotation or preview import does not trigger.
        assert!(!detect_compose_preview_in_text(
            "package com.example\nfun helper(@PreviewParameter(P::class) x: Int) {}"
        ));
    }

    #[test]
    fn parses_kotlin_package_with_file_annotations() {
        let src = "@file:JvmName(\"CustomPreviews\")\n// header\npackage com.example.compose\n\nimport foo.Bar\n";
        assert_eq!(parse_kotlin_package(src).as_deref(), Some("com.example.compose"));
        assert_eq!(parse_kotlin_package("import foo.Bar\n@Preview fun X() {}").as_deref(), Some(""));
    }

    #[test]
    fn scans_compose_previews_directly_from_source() {
        let src = r#"
@file:JvmName("CropPreviews")
package me.example.selector

import androidx.compose.runtime.Composable
import androidx.compose.ui.tooling.preview.Preview

// @Preview
// @Composable
// fun CommentedOut() {}

@Preview(name = "头像 1:1", showBackground = true, widthDp = 390, heightDp = 844)
@Preview(name = "暗色", uiMode = Configuration.UI_MODE_NIGHT_YES, backgroundColor = 0xFF112233)
@Composable
private fun CropScreenPreview() {
    val nested = {
        @Preview
        @Composable
        fun IgnoredNested() {}
    }
}

@Preview
@Composable
fun HelperWithRequiredArg(title: String) {}
"#;
        let items = scan_compose_previews_in_text(src, Path::new("CropScreen.kt"));
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].fqcn, "me.example.selector.CropPreviews");
        assert_eq!(items[0].method, "CropScreenPreview");
        assert_eq!(items[0].id, "me.example.selector.CropPreviews#CropScreenPreview#0");
        assert_eq!(items[0].display_name, "CropScreenPreview \u{2014} 头像 1:1");
        assert_eq!(items[0].width_dp, Some(390));
        assert_eq!(items[0].height_dp, Some(844));
        assert!(items[0].show_background);
        assert!(!items[0].night);

        assert_eq!(items[1].id, "me.example.selector.CropPreviews#CropScreenPreview#1");
        assert_eq!(items[1].display_name, "CropScreenPreview \u{2014} 暗色");
        assert!(items[1].night);
        assert_eq!(items[1].background_color.as_deref(), Some("#FF112233"));
    }
}
