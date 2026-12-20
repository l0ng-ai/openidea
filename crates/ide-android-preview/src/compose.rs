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
}
