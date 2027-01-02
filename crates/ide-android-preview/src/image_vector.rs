//! Pure-Rust static parser for Jetpack Compose / Compose Multiplatform
//! `ImageVector.Builder(...)` Kotlin files, emitting standard inline SVG previews
//! with zero Gradle or JVM overhead.

use std::fmt::Write as _;
use std::path::Path;

use serde::{Deserialize, Serialize};
use specta::Type;

/// One parsed `ImageVector.Builder(...)` icon discovered in a Kotlin source file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ParsedImageVector {
    /// Icon display name (`name = "..."` or enclosing `val`/`fun` identifier).
    pub name: String,
    /// 1-based source line where the icon declaration or `ImageVector.Builder` starts.
    pub line: u32,
    pub default_width_dp: f32,
    pub default_height_dp: f32,
    pub viewport_width: f32,
    pub viewport_height: f32,
    pub path_count: u32,
    /// Standalone `<svg ...>...</svg>` markup ready for preview rendering.
    pub svg: String,
}

/// Parses all `ImageVector.Builder(...)` definitions in a Kotlin file, or a `<vector>`
/// Android VectorDrawable XML file, returning standalone SVG previews.
pub fn parse_image_vectors_in_file(file: &Path) -> Vec<ParsedImageVector> {
    let Ok(text) = std::fs::read_to_string(file) else {
        return Vec::new();
    };
    let fallback_name = file.file_stem().and_then(|s| s.to_str()).unwrap_or("ImageVector");
    if file.extension().is_some_and(|e| e.eq_ignore_ascii_case("xml")) {
        return parse_vector_drawable_xml(&text, fallback_name);
    }
    parse_image_vectors_in_text(&text, fallback_name)
}

/// Parses an Android `<vector>` drawable XML into a standalone SVG preview.
pub fn parse_vector_drawable_xml(xml: &str, name: &str) -> Vec<ParsedImageVector> {
    let Some(vec_start) = xml.find("<vector") else {
        return Vec::new();
    };
    let Some(vec_tag_end_rel) = xml[vec_start..].find('>') else {
        return Vec::new();
    };
    let vec_header = &xml[vec_start..vec_start + vec_tag_end_rel + 1];
    let default_width_dp = extract_xml_attr(vec_header, "width").and_then(|v| parse_kotlin_float(&v)).unwrap_or(24.0);
    let default_height_dp =
        extract_xml_attr(vec_header, "height").and_then(|v| parse_kotlin_float(&v)).unwrap_or(default_width_dp);
    let viewport_width =
        extract_xml_attr(vec_header, "viewportWidth").and_then(|v| parse_kotlin_float(&v)).unwrap_or(default_width_dp);
    let viewport_height = extract_xml_attr(vec_header, "viewportHeight")
        .and_then(|v| parse_kotlin_float(&v))
        .unwrap_or(default_height_dp);
    let tint = extract_xml_attr(vec_header, "tint").and_then(|v| parse_xml_color(&v));
    let line = byte_offset_to_line(xml, vec_start);

    let mut body = String::new();
    let mut path_count = 0u32;
    let mut cursor = vec_start + vec_tag_end_rel + 1;
    let bytes = xml.as_bytes();

    while cursor < bytes.len() {
        let Some(lt_rel) = xml[cursor..].find('<') else {
            break;
        };
        let tag_start = cursor + lt_rel;
        if xml[tag_start..].starts_with("<!--") {
            if let Some(end_c) = xml[tag_start + 4..].find("-->") {
                cursor = tag_start + 4 + end_c + 3;
                continue;
            }
            break;
        }
        let Some(gt_rel) = xml[tag_start..].find('>') else {
            break;
        };
        let tag_end = tag_start + gt_rel + 1;
        let tag = &xml[tag_start..tag_end];
        cursor = tag_end;

        if tag.starts_with("</group") {
            body.push_str("</g>");
        } else if tag.starts_with("<group") {
            let tx = extract_xml_attr(tag, "translateX").and_then(|v| parse_kotlin_float(&v)).unwrap_or(0.0);
            let ty = extract_xml_attr(tag, "translateY").and_then(|v| parse_kotlin_float(&v)).unwrap_or(0.0);
            let rot = extract_xml_attr(tag, "rotation").and_then(|v| parse_kotlin_float(&v)).unwrap_or(0.0);
            let px = extract_xml_attr(tag, "pivotX").and_then(|v| parse_kotlin_float(&v)).unwrap_or(0.0);
            let py = extract_xml_attr(tag, "pivotY").and_then(|v| parse_kotlin_float(&v)).unwrap_or(0.0);
            let sx = extract_xml_attr(tag, "scaleX").and_then(|v| parse_kotlin_float(&v)).unwrap_or(1.0);
            let sy = extract_xml_attr(tag, "scaleY").and_then(|v| parse_kotlin_float(&v)).unwrap_or(1.0);
            let mut parts = Vec::new();
            if tx.abs() > 1e-5 || ty.abs() > 1e-5 {
                parts.push(format!("translate({} {})", fmt_num(tx), fmt_num(ty)));
            }
            let has_pivot = px.abs() > 1e-5 || py.abs() > 1e-5;
            let has_rot = rot.abs() > 1e-5;
            let has_scale = (sx - 1.0).abs() > 1e-5 || (sy - 1.0).abs() > 1e-5;
            if has_pivot && (has_rot || has_scale) {
                parts.push(format!("translate({} {})", fmt_num(px), fmt_num(py)));
            }
            if has_rot {
                parts.push(format!("rotate({})", fmt_num(rot)));
            }
            if has_scale {
                parts.push(format!("scale({} {})", fmt_num(sx), fmt_num(sy)));
            }
            if has_pivot && (has_rot || has_scale) {
                parts.push(format!("translate({} {})", fmt_num(-px), fmt_num(-py)));
            }
            if parts.is_empty() {
                body.push_str("<g>");
            } else {
                let _ = write!(body, "<g transform=\"{}\">", parts.join(" "));
            }
            if tag.ends_with("/>") {
                body.push_str("</g>");
            }
        } else if tag.starts_with("<path")
            && let Some(d) = extract_xml_attr(tag, "pathData")
            && !d.trim().is_empty()
        {
            let fill = extract_xml_attr(tag, "fillColor")
                .and_then(|v| parse_xml_color(&v))
                .or_else(|| tint.clone())
                .unwrap_or_else(|| "none".to_owned());
            let stroke = extract_xml_attr(tag, "strokeColor")
                .and_then(|v| parse_xml_color(&v))
                .unwrap_or_else(|| "none".to_owned());
            let _ = write!(body, "<path d=\"{}\" fill=\"{fill}\"", d.trim());
            if let Some(a) = extract_xml_attr(tag, "fillAlpha").and_then(|v| parse_kotlin_float(&v))
                && (a - 1.0).abs() > 1e-4
            {
                let _ = write!(body, " fill-opacity=\"{}\"", fmt_num(a));
            }
            if stroke != "none" {
                let _ = write!(body, " stroke=\"{stroke}\"");
                if let Some(w) = extract_xml_attr(tag, "strokeWidth").and_then(|v| parse_kotlin_float(&v)) {
                    let _ = write!(body, " stroke-width=\"{}\"", fmt_num(w));
                }
                if let Some(a) = extract_xml_attr(tag, "strokeAlpha").and_then(|v| parse_kotlin_float(&v))
                    && (a - 1.0).abs() > 1e-4
                {
                    let _ = write!(body, " stroke-opacity=\"{}\"", fmt_num(a));
                }
                if let Some(cap) = extract_xml_attr(tag, "strokeLineCap") {
                    let _ = write!(body, " stroke-linecap=\"{}\"", cap.to_ascii_lowercase());
                }
                if let Some(join) = extract_xml_attr(tag, "strokeLineJoin") {
                    let _ = write!(body, " stroke-linejoin=\"{}\"", join.to_ascii_lowercase());
                }
            }
            if extract_xml_attr(tag, "fillType").is_some_and(|v| v.eq_ignore_ascii_case("evenOdd")) {
                body.push_str(" fill-rule=\"evenodd\"");
            }
            body.push_str("/>");
            path_count += 1;
        }
    }

    if path_count == 0 {
        return Vec::new();
    }
    let svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {} {}\" width=\"100%\" height=\"100%\">{body}</svg>",
        fmt_num(viewport_width),
        fmt_num(viewport_height)
    );
    vec![ParsedImageVector {
        name: name.to_owned(),
        line,
        default_width_dp,
        default_height_dp,
        viewport_width,
        viewport_height,
        path_count,
        svg,
    }]
}

fn extract_xml_attr(tag: &str, attr_local: &str) -> Option<String> {
    for needle in [format!("android:{attr_local}="), format!(" {attr_local}=")] {
        if let Some(pos) = tag.find(&needle) {
            let after = tag[pos + needle.len()..].trim_start();
            if let Some(quote) = after.bytes().next()
                && (quote == b'"' || quote == b'\'')
                && let Some(end) = after[1..].find(quote as char)
            {
                return Some(after[1..1 + end].to_owned());
            }
        }
    }
    None
}

fn parse_xml_color(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(hex) = s.strip_prefix('#') {
        match hex.len() {
            3 | 6 => return Some(s.to_owned()),
            4 => {
                let chars: Vec<char> = hex.chars().collect();
                let a = u8::from_str_radix(&format!("{}{}", chars[0], chars[0]), 16).ok()?;
                let r = u8::from_str_radix(&format!("{}{}", chars[1], chars[1]), 16).ok()?;
                let g = u8::from_str_radix(&format!("{}{}", chars[2], chars[2]), 16).ok()?;
                let b = u8::from_str_radix(&format!("{}{}", chars[3], chars[3]), 16).ok()?;
                return Some(format!("rgba({r},{g},{b},{:.3})", f32::from(a) / 255.0));
            }
            8 => {
                let val = u32::from_str_radix(hex, 16).ok()?;
                let a = ((val >> 24) & 0xFF) as u8;
                let r = ((val >> 16) & 0xFF) as u8;
                let g = ((val >> 8) & 0xFF) as u8;
                let b = (val & 0xFF) as u8;
                return if a == 255 {
                    Some(format!("#{r:02X}{g:02X}{b:02X}"))
                } else {
                    Some(format!("rgba({r},{g},{b},{:.3})", f32::from(a) / 255.0))
                };
            }
            _ => return None,
        }
    }
    if s.starts_with("@color/") || s.starts_with("?attr/") || s.starts_with("?android:attr/") {
        return Some("#9AA0A6".to_owned());
    }
    None
}

/// Parses all `ImageVector.Builder(...)` definitions in Kotlin source text.
pub fn parse_image_vectors_in_text(source: &str, fallback_name: &str) -> Vec<ParsedImageVector> {
    if !source.contains("ImageVector.Builder") {
        return Vec::new();
    }
    let clean = strip_comments(source);
    let bytes = clean.as_bytes();
    let mut out = Vec::new();
    let mut search_from = 0usize;

    while let Some(rel) = clean[search_from..].find("ImageVector.Builder") {
        let builder_pos = search_from + rel;
        let after_ident = builder_pos + "ImageVector.Builder".len();
        let open_paren = skip_ws(bytes, after_ident);
        if open_paren >= bytes.len() || bytes[open_paren] != b'(' {
            search_from = after_ident;
            continue;
        }
        let Some(close_paren) = find_matching_delim(bytes, open_paren, b'(', b')') else {
            break;
        };

        let header_args = &clean[open_paren + 1..close_paren];
        let mut name = extract_string_arg(header_args, "name")
            .filter(|s| !s.is_empty())
            .or_else(|| find_enclosing_decl_name(&clean[..builder_pos]))
            .unwrap_or_else(|| {
                if out.is_empty() { fallback_name.to_owned() } else { format!("{fallback_name}_{}", out.len() + 1) }
            });
        // Strip leading namespace prefix like "Filled.Add" -> keep full name as-is if clean.
        if name.trim().is_empty() {
            name = fallback_name.to_owned();
        }

        let default_width_dp = extract_number_arg(header_args, "defaultWidth", 0).unwrap_or(24.0);
        let default_height_dp = extract_number_arg(header_args, "defaultHeight", 1).unwrap_or(default_width_dp);
        let viewport_width = extract_number_arg(header_args, "viewportWidth", 2).unwrap_or(default_width_dp);
        let viewport_height = extract_number_arg(header_args, "viewportHeight", 3).unwrap_or(default_height_dp);
        let auto_mirror = extract_bool_arg(header_args, "autoMirror").unwrap_or(false);
        let line = byte_offset_to_line(&clean, builder_pos);

        // Locate the builder body: either `.apply { ... }` or chained `.path(...)` / `.group(...)` until `.build()`.
        let mut cursor = close_paren + 1;
        let mut svg_body = String::new();
        let mut defs = String::new();
        let mut path_count = 0u32;
        let mut grad_seq = 0u32;

        // Check for `.apply { ... }` or `.also { ... }` right after Builder(...)
        let next_pos = skip_ws(bytes, cursor);
        if clean[next_pos..].starts_with(".apply") || clean[next_pos..].starts_with(".also") {
            let after_apply = next_pos + if clean[next_pos..].starts_with(".apply") { 6 } else { 5 };
            let brace_pos = skip_ws(bytes, after_apply);
            if brace_pos < bytes.len()
                && bytes[brace_pos] == b'{'
                && let Some(close_brace) = find_matching_delim(bytes, brace_pos, b'{', b'}')
            {
                let body = &clean[brace_pos + 1..close_brace];
                parse_builder_block(body, &mut svg_body, &mut defs, &mut path_count, &mut grad_seq);
                cursor = close_brace + 1;
            }
        } else {
            // Chained style: `ImageVector.Builder(...).path(...) { ... }.build()`
            let end_chain = find_chain_end(&clean, cursor);
            let chain_slice = &clean[cursor..end_chain];
            parse_builder_block(chain_slice, &mut svg_body, &mut defs, &mut path_count, &mut grad_seq);
            cursor = end_chain;
        }

        if path_count > 0 {
            let mut svg = String::new();
            let _ = write!(
                svg,
                "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {} {}\" width=\"100%\" height=\"100%\">",
                fmt_num(viewport_width),
                fmt_num(viewport_height),
            );
            if !defs.is_empty() {
                let _ = write!(svg, "<defs>{defs}</defs>");
            }
            if auto_mirror {
                let _ = write!(svg, "<g>{svg_body}</g>");
            } else {
                svg.push_str(&svg_body);
            }
            svg.push_str("</svg>");

            out.push(ParsedImageVector {
                name,
                line,
                default_width_dp,
                default_height_dp,
                viewport_width,
                viewport_height,
                path_count,
                svg,
            });
        }

        search_from = cursor.max(close_paren + 1);
    }

    out
}

fn find_chain_end(src: &str, start: usize) -> usize {
    let bytes = src.as_bytes();
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'{' {
            if let Some(end) = find_matching_delim(bytes, i, b'{', b'}') {
                i = end + 1;
                continue;
            }
            break;
        }
        if b == b'(' {
            if let Some(end) = find_matching_delim(bytes, i, b'(', b')') {
                i = end + 1;
                continue;
            }
            break;
        }
        if src[i..].starts_with(".build()") {
            return i + ".build()".len();
        }
        if src[i..].starts_with("ImageVector.Builder") {
            return i;
        }
        i += 1;
    }
    bytes.len()
}

fn parse_builder_block(
    block: &str,
    svg_out: &mut String,
    defs_out: &mut String,
    path_count: &mut u32,
    grad_seq: &mut u32,
) {
    let bytes = block.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        // Look for `group` or `path` or `addPath` identifier boundaries.
        if let Some((kw, kw_end)) = match_call_keyword(block, i) {
            let mut pos = skip_ws(bytes, kw_end);
            let mut args_slice = "";
            if pos < bytes.len() && bytes[pos] == b'(' {
                if let Some(close_p) = find_matching_delim(bytes, pos, b'(', b')') {
                    args_slice = &block[pos + 1..close_p];
                    pos = skip_ws(bytes, close_p + 1);
                } else {
                    i = kw_end;
                    continue;
                }
            }
            let mut lambda_slice = None;
            if pos < bytes.len()
                && bytes[pos] == b'{'
                && let Some(close_b) = find_matching_delim(bytes, pos, b'{', b'}')
            {
                lambda_slice = Some(&block[pos + 1..close_b]);
                pos = close_b + 1;
            }

            match kw {
                "group" => {
                    let mut inner = String::new();
                    if let Some(body) = lambda_slice {
                        parse_builder_block(body, &mut inner, defs_out, path_count, grad_seq);
                    }
                    let transform = build_group_transform(args_slice);
                    if transform.is_empty() {
                        let _ = write!(svg_out, "<g>{inner}</g>");
                    } else {
                        let _ = write!(svg_out, "<g transform=\"{transform}\">{inner}</g>");
                    }
                    i = pos;
                    continue;
                }
                "path" => {
                    if let Some(body) = lambda_slice {
                        let d = parse_path_commands(body);
                        if !d.is_empty() {
                            emit_svg_path(args_slice, &d, svg_out, defs_out, grad_seq);
                            *path_count += 1;
                        }
                    }
                    i = pos;
                    continue;
                }
                "addPath" => {
                    let d = if let Some(body) = lambda_slice {
                        parse_path_commands(body)
                    } else if let Some(raw_d) =
                        extract_string_arg(args_slice, "pathData").or_else(|| extract_add_path_nodes_string(args_slice))
                    {
                        raw_d
                    } else if let Some(pd_body) = extract_lambda_in_args(args_slice, "PathData") {
                        parse_path_commands(pd_body)
                    } else {
                        String::new()
                    };
                    if !d.is_empty() {
                        emit_svg_path(args_slice, &d, svg_out, defs_out, grad_seq);
                        *path_count += 1;
                    }
                    i = pos;
                    continue;
                }
                _ => {}
            }
        }
        i += 1;
    }
}

fn match_call_keyword(src: &str, pos: usize) -> Option<(&'static str, usize)> {
    let bytes = src.as_bytes();
    if pos > 0 && is_ident_char(bytes[pos - 1]) {
        return None;
    }
    for kw in ["addPath", "group", "path"] {
        if src[pos..].starts_with(kw) {
            let end = pos + kw.len();
            if end < bytes.len() && is_ident_char(bytes[end]) {
                continue;
            }
            let next = skip_ws(bytes, end);
            if next < bytes.len() && (bytes[next] == b'(' || bytes[next] == b'{') {
                return Some((kw, end));
            }
        }
    }
    None
}

fn build_group_transform(args: &str) -> String {
    let tx = extract_number_arg_named(args, "translationX").unwrap_or(0.0);
    let ty = extract_number_arg_named(args, "translationY").unwrap_or(0.0);
    let rot = extract_number_arg_named(args, "rotate").unwrap_or(0.0);
    let px = extract_number_arg_named(args, "pivotX").unwrap_or(0.0);
    let py = extract_number_arg_named(args, "pivotY").unwrap_or(0.0);
    let sx = extract_number_arg_named(args, "scaleX").unwrap_or(1.0);
    let sy = extract_number_arg_named(args, "scaleY").unwrap_or(1.0);

    let mut parts = Vec::new();
    if tx.abs() > 1e-5 || ty.abs() > 1e-5 {
        parts.push(format!("translate({} {})", fmt_num(tx), fmt_num(ty)));
    }
    let has_pivot = px.abs() > 1e-5 || py.abs() > 1e-5;
    let has_rot = rot.abs() > 1e-5;
    let has_scale = (sx - 1.0).abs() > 1e-5 || (sy - 1.0).abs() > 1e-5;
    if has_pivot && (has_rot || has_scale) {
        parts.push(format!("translate({} {})", fmt_num(px), fmt_num(py)));
    }
    if has_rot {
        parts.push(format!("rotate({})", fmt_num(rot)));
    }
    if has_scale {
        parts.push(format!("scale({} {})", fmt_num(sx), fmt_num(sy)));
    }
    if has_pivot && (has_rot || has_scale) {
        parts.push(format!("translate({} {})", fmt_num(-px), fmt_num(-py)));
    }
    parts.join(" ")
}

fn emit_svg_path(args: &str, d: &str, svg_out: &mut String, defs_out: &mut String, grad_seq: &mut u32) {
    let fill_expr = extract_named_expr(args, "fill");
    let stroke_expr = extract_named_expr(args, "stroke");

    let fill_attr = match fill_expr.as_deref() {
        Some(expr) => resolve_brush(expr, defs_out, grad_seq),
        None => "none".to_owned(),
    };
    let stroke_attr = match stroke_expr.as_deref() {
        Some(expr) => resolve_brush(expr, defs_out, grad_seq),
        None => "none".to_owned(),
    };

    let fill_alpha = extract_number_arg_named(args, "fillAlpha");
    let stroke_alpha = extract_number_arg_named(args, "strokeAlpha");
    let stroke_width = extract_number_arg_named(args, "strokeLineWidth");
    let stroke_miter = extract_number_arg_named(args, "strokeLineMiter");

    let _ = write!(svg_out, "<path d=\"{d}\" fill=\"{fill_attr}\"");
    if let Some(a) = fill_alpha
        && (a - 1.0).abs() > 1e-4
    {
        let _ = write!(svg_out, " fill-opacity=\"{}\"", fmt_num(a));
    }
    if stroke_attr != "none" {
        let _ = write!(svg_out, " stroke=\"{stroke_attr}\"");
        if let Some(a) = stroke_alpha
            && (a - 1.0).abs() > 1e-4
        {
            let _ = write!(svg_out, " stroke-opacity=\"{}\"", fmt_num(a));
        }
        if let Some(w) = stroke_width {
            let _ = write!(svg_out, " stroke-width=\"{}\"", fmt_num(w));
        }
        if let Some(cap) = extract_named_expr(args, "strokeLineCap") {
            let svg_cap = if cap.contains("Round") {
                "round"
            } else if cap.contains("Square") {
                "square"
            } else {
                "butt"
            };
            let _ = write!(svg_out, " stroke-linecap=\"{svg_cap}\"");
        }
        if let Some(join) = extract_named_expr(args, "strokeLineJoin") {
            let svg_join = if join.contains("Round") {
                "round"
            } else if join.contains("Bevel") {
                "bevel"
            } else {
                "miter"
            };
            let _ = write!(svg_out, " stroke-linejoin=\"{svg_join}\"");
        }
        if let Some(m) = stroke_miter {
            let _ = write!(svg_out, " stroke-miterlimit=\"{}\"", fmt_num(m));
        }
    }
    if let Some(fill_type) = extract_named_expr(args, "pathFillType")
        && fill_type.contains("EvenOdd")
    {
        svg_out.push_str(" fill-rule=\"evenodd\"");
    }
    svg_out.push_str("/>");
}

fn resolve_brush(expr: &str, defs_out: &mut String, grad_seq: &mut u32) -> String {
    let trimmed = expr.trim();
    if trimmed == "null" {
        return "none".to_owned();
    }
    if trimmed.contains("linearGradient") {
        let colors = extract_all_colors(trimmed);
        if !colors.is_empty() {
            *grad_seq += 1;
            let id = format!("lg{}", *grad_seq);
            let _ = write!(defs_out, "<linearGradient id=\"{id}\" x1=\"0%\" y1=\"0%\" x2=\"100%\" y2=\"100%\">");
            let n = colors.len();
            for (idx, c) in colors.iter().enumerate() {
                let pct = if n <= 1 { 0 } else { (idx * 100) / (n - 1) };
                let _ = write!(defs_out, "<stop offset=\"{pct}%\" stop-color=\"{c}\"/>");
            }
            defs_out.push_str("</linearGradient>");
            return format!("url(#{id})");
        }
    }
    if trimmed.contains("radialGradient") {
        let colors = extract_all_colors(trimmed);
        if !colors.is_empty() {
            *grad_seq += 1;
            let id = format!("rg{}", *grad_seq);
            let _ = write!(defs_out, "<radialGradient id=\"{id}\">");
            let n = colors.len();
            for (idx, c) in colors.iter().enumerate() {
                let pct = if n <= 1 { 0 } else { (idx * 100) / (n - 1) };
                let _ = write!(defs_out, "<stop offset=\"{pct}%\" stop-color=\"{c}\"/>");
            }
            defs_out.push_str("</radialGradient>");
            return format!("url(#{id})");
        }
    }
    parse_single_color(trimmed).unwrap_or_else(|| "currentColor".to_owned())
}

fn extract_all_colors(expr: &str) -> Vec<String> {
    let mut colors = Vec::new();
    let mut pos = 0;
    while let Some(rel) = expr[pos..].find("Color") {
        let start = pos + rel;
        let rest = &expr[start..];
        if let Some(c) = parse_single_color(rest) {
            colors.push(c);
        }
        pos = start + 5;
    }
    colors
}

fn parse_single_color(expr: &str) -> Option<String> {
    // Named Compose colors: `Color.White`, `Color.Black`, etc.
    for (name, hex) in [
        ("Color.White", "#FFFFFF"),
        ("Color.Black", "#000000"),
        ("Color.Red", "#FF0000"),
        ("Color.Green", "#00FF00"),
        ("Color.Blue", "#0000FF"),
        ("Color.Yellow", "#FFFF00"),
        ("Color.Cyan", "#00FFFF"),
        ("Color.Magenta", "#FF00FF"),
        ("Color.DarkGray", "#444444"),
        ("Color.LightGray", "#CCCCCC"),
        ("Color.Gray", "#888888"),
        ("Color.Transparent", "none"),
    ] {
        if expr.contains(name) {
            return Some(hex.to_owned());
        }
    }
    // `Color(0xAARRGGBB)` or `Color(0xRRGGBB)`
    if let Some(idx) = expr.find("Color(") {
        let bytes = expr.as_bytes();
        let open = idx + 5;
        if let Some(close) = find_matching_delim(bytes, open, b'(', b')') {
            let inner = expr[open + 1..close].trim();
            if let Some(hex_pos) = inner.find("0x").or_else(|| inner.find("0X")) {
                let hex_str: String = inner[hex_pos + 2..]
                    .chars()
                    .take_while(|c| c.is_ascii_hexdigit() || *c == '_')
                    .filter(|c| *c != '_')
                    .collect();
                if let Ok(val) = u64::from_str_radix(&hex_str, 16) {
                    if hex_str.len() <= 6 {
                        return Some(format!("#{:06X}", val & 0xFF_FFFF));
                    }
                    let a = ((val >> 24) & 0xFF) as u8;
                    let r = ((val >> 16) & 0xFF) as u8;
                    let g = ((val >> 8) & 0xFF) as u8;
                    let b = (val & 0xFF) as u8;
                    return if a == 255 {
                        Some(format!("#{r:02X}{g:02X}{b:02X}"))
                    } else {
                        Some(format!("rgba({r},{g},{b},{:.3})", f32::from(a) / 255.0))
                    };
                }
            }
        }
    }
    None
}

/// Parses Compose `PathBuilder` calls inside a `path { ... }` lambda into an SVG `d` string.
fn parse_path_commands(body: &str) -> String {
    let bytes = body.as_bytes();
    let mut d = String::new();
    let mut i = 0usize;

    while i < bytes.len() {
        if !is_ident_start(bytes[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && is_ident_char(bytes[i]) {
            i += 1;
        }
        let cmd = &body[start..i];
        let open = skip_ws(bytes, i);
        if open >= bytes.len() || bytes[open] != b'(' {
            continue;
        }
        let Some(close) = find_matching_delim(bytes, open, b'(', b')') else {
            break;
        };
        let args = &body[open + 1..close];
        i = close + 1;

        match cmd {
            "close" => push_cmd(&mut d, "Z"),
            "moveTo" => {
                if let Some((x, y)) = two_nums(args, "x", "y") {
                    push_cmd(&mut d, &format!("M{} {}", fmt_num(x), fmt_num(y)));
                }
            }
            "moveToRelative" => {
                if let Some((dx, dy)) = two_nums(args, "dx", "dy") {
                    push_cmd(&mut d, &format!("m{} {}", fmt_num(dx), fmt_num(dy)));
                }
            }
            "lineTo" => {
                if let Some((x, y)) = two_nums(args, "x", "y") {
                    push_cmd(&mut d, &format!("L{} {}", fmt_num(x), fmt_num(y)));
                }
            }
            "lineToRelative" => {
                if let Some((dx, dy)) = two_nums(args, "dx", "dy") {
                    push_cmd(&mut d, &format!("l{} {}", fmt_num(dx), fmt_num(dy)));
                }
            }
            "horizontalLineTo" => {
                if let Some(x) = one_num(args, "x") {
                    push_cmd(&mut d, &format!("H{}", fmt_num(x)));
                }
            }
            "horizontalLineToRelative" => {
                if let Some(dx) = one_num(args, "dx") {
                    push_cmd(&mut d, &format!("h{}", fmt_num(dx)));
                }
            }
            "verticalLineTo" => {
                if let Some(y) = one_num(args, "y") {
                    push_cmd(&mut d, &format!("V{}", fmt_num(y)));
                }
            }
            "verticalLineToRelative" => {
                if let Some(dy) = one_num(args, "dy") {
                    push_cmd(&mut d, &format!("v{}", fmt_num(dy)));
                }
            }
            "curveTo" => {
                if let Some(v) = n_nums(args, &["x1", "y1", "x2", "y2", "x3", "y3"]) {
                    push_cmd(
                        &mut d,
                        &format!(
                            "C{} {} {} {} {} {}",
                            fmt_num(v[0]),
                            fmt_num(v[1]),
                            fmt_num(v[2]),
                            fmt_num(v[3]),
                            fmt_num(v[4]),
                            fmt_num(v[5])
                        ),
                    );
                }
            }
            "curveToRelative" => {
                if let Some(v) = n_nums(args, &["dx1", "dy1", "dx2", "dy2", "dx3", "dy3"]) {
                    push_cmd(
                        &mut d,
                        &format!(
                            "c{} {} {} {} {} {}",
                            fmt_num(v[0]),
                            fmt_num(v[1]),
                            fmt_num(v[2]),
                            fmt_num(v[3]),
                            fmt_num(v[4]),
                            fmt_num(v[5])
                        ),
                    );
                }
            }
            "reflectiveCurveTo" => {
                if let Some(v) = n_nums(args, &["x1", "y1", "x2", "y2"]) {
                    push_cmd(
                        &mut d,
                        &format!("S{} {} {} {}", fmt_num(v[0]), fmt_num(v[1]), fmt_num(v[2]), fmt_num(v[3])),
                    );
                }
            }
            "reflectiveCurveToRelative" => {
                if let Some(v) = n_nums(args, &["dx1", "dy1", "dx2", "dy2"]) {
                    push_cmd(
                        &mut d,
                        &format!("s{} {} {} {}", fmt_num(v[0]), fmt_num(v[1]), fmt_num(v[2]), fmt_num(v[3])),
                    );
                }
            }
            "quadTo" => {
                if let Some(v) = n_nums(args, &["x1", "y1", "x2", "y2"]) {
                    push_cmd(
                        &mut d,
                        &format!("Q{} {} {} {}", fmt_num(v[0]), fmt_num(v[1]), fmt_num(v[2]), fmt_num(v[3])),
                    );
                }
            }
            "quadToRelative" => {
                if let Some(v) = n_nums(args, &["dx1", "dy1", "dx2", "dy2"]) {
                    push_cmd(
                        &mut d,
                        &format!("q{} {} {} {}", fmt_num(v[0]), fmt_num(v[1]), fmt_num(v[2]), fmt_num(v[3])),
                    );
                }
            }
            "reflectiveQuadTo" => {
                if let Some((x, y)) = two_nums(args, "x1", "y1").or_else(|| two_nums(args, "x", "y")) {
                    push_cmd(&mut d, &format!("T{} {}", fmt_num(x), fmt_num(y)));
                }
            }
            "reflectiveQuadToRelative" => {
                if let Some((dx, dy)) = two_nums(args, "dx1", "dy1").or_else(|| two_nums(args, "dx", "dy")) {
                    push_cmd(&mut d, &format!("t{} {}", fmt_num(dx), fmt_num(dy)));
                }
            }
            "arcTo" => {
                if let Some(s) = format_arc_cmd(args, false) {
                    push_cmd(&mut d, &s);
                }
            }
            "arcToRelative" => {
                if let Some(s) = format_arc_cmd(args, true) {
                    push_cmd(&mut d, &s);
                }
            }
            _ => {}
        }
    }

    d
}

fn format_arc_cmd(args: &str, relative: bool) -> Option<String> {
    let parts = split_top_level_args(args);
    let rx = arg_num(&parts, if relative { "a" } else { "horizontalEllipseRadius" }, 0)
        .or_else(|| arg_num(&parts, "a", 0))?;
    let ry =
        arg_num(&parts, if relative { "b" } else { "verticalEllipseRadius" }, 1).or_else(|| arg_num(&parts, "b", 1))?;
    let theta = arg_num(&parts, "theta", 2)?;
    let large = arg_bool(&parts, "isMoreThanHalf", 3)?;
    let sweep = arg_bool(&parts, "isPositiveArc", 4)?;
    let x = arg_num(&parts, if relative { "dx1" } else { "x1" }, 5)?;
    let y = arg_num(&parts, if relative { "dy1" } else { "y1" }, 6)?;
    let op = if relative { 'a' } else { 'A' };
    Some(format!(
        "{op}{} {} {} {} {} {} {}",
        fmt_num(rx),
        fmt_num(ry),
        fmt_num(theta),
        if large { 1 } else { 0 },
        if sweep { 1 } else { 0 },
        fmt_num(x),
        fmt_num(y)
    ))
}

fn push_cmd(d: &mut String, part: &str) {
    if !d.is_empty() {
        d.push(' ');
    }
    d.push_str(part);
}

fn one_num(args: &str, name: &str) -> Option<f32> {
    let parts = split_top_level_args(args);
    arg_num(&parts, name, 0)
}

fn two_nums(args: &str, n0: &str, n1: &str) -> Option<(f32, f32)> {
    let parts = split_top_level_args(args);
    Some((arg_num(&parts, n0, 0)?, arg_num(&parts, n1, 1)?))
}

fn n_nums(args: &str, names: &[&str]) -> Option<Vec<f32>> {
    let parts = split_top_level_args(args);
    let mut out = Vec::with_capacity(names.len());
    for (idx, name) in names.iter().enumerate() {
        out.push(arg_num(&parts, name, idx)?);
    }
    Some(out)
}

fn arg_num(parts: &[&str], name: &str, positional_idx: usize) -> Option<f32> {
    for p in parts {
        if let Some((k, v)) = split_named(p)
            && k == name
        {
            return parse_kotlin_float(v);
        }
    }
    parts.get(positional_idx).and_then(|p| if split_named(p).is_some() { None } else { parse_kotlin_float(p) })
}

fn arg_bool(parts: &[&str], name: &str, positional_idx: usize) -> Option<bool> {
    for p in parts {
        if let Some((k, v)) = split_named(p)
            && k == name
        {
            return parse_bool(v);
        }
    }
    parts.get(positional_idx).and_then(|p| if split_named(p).is_some() { None } else { parse_bool(p) })
}

fn parse_bool(s: &str) -> Option<bool> {
    match s.trim() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

fn parse_kotlin_float(raw: &str) -> Option<f32> {
    let mut s = raw.trim();
    for suffix in [".dp", ".sp", ".f", "f", "F", "d", "D"] {
        if let Some(stripped) = s.strip_suffix(suffix) {
            s = stripped.trim();
            break;
        }
    }
    let cleaned: String = s.chars().filter(|c| *c != '_').collect();
    cleaned.parse::<f32>().ok()
}

fn extract_number_arg(args: &str, name: &str, positional_idx: usize) -> Option<f32> {
    let parts = split_top_level_args(args);
    arg_num(&parts, name, positional_idx)
}

fn extract_number_arg_named(args: &str, name: &str) -> Option<f32> {
    let parts = split_top_level_args(args);
    for p in parts {
        if let Some((k, v)) = split_named(p)
            && k == name
        {
            return parse_kotlin_float(v);
        }
    }
    None
}

fn extract_bool_arg(args: &str, name: &str) -> Option<bool> {
    let parts = split_top_level_args(args);
    for p in parts {
        if let Some((k, v)) = split_named(p)
            && k == name
        {
            return parse_bool(v);
        }
    }
    None
}

fn extract_string_arg(args: &str, name: &str) -> Option<String> {
    let parts = split_top_level_args(args);
    for p in parts {
        if let Some((k, v)) = split_named(p)
            && k == name
        {
            return unquote_string(v);
        }
    }
    None
}

fn extract_named_expr(args: &str, name: &str) -> Option<String> {
    let parts = split_top_level_args(args);
    for p in parts {
        if let Some((k, v)) = split_named(p)
            && k == name
        {
            return Some(v.trim().to_owned());
        }
    }
    None
}

fn extract_add_path_nodes_string(args: &str) -> Option<String> {
    let idx = args.find("addPathNodes(")?;
    let bytes = args.as_bytes();
    let open = idx + "addPathNodes".len();
    let close = find_matching_delim(bytes, open, b'(', b')')?;
    unquote_string(&args[open + 1..close])
}

fn extract_lambda_in_args<'a>(args: &'a str, fn_name: &str) -> Option<&'a str> {
    let idx = args.find(fn_name)?;
    let bytes = args.as_bytes();
    let brace = skip_ws(bytes, idx + fn_name.len());
    if brace < bytes.len() && bytes[brace] == b'{' {
        let close = find_matching_delim(bytes, brace, b'{', b'}')?;
        return Some(&args[brace + 1..close]);
    }
    None
}

fn unquote_string(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') { Some(s[1..s.len() - 1].to_owned()) } else { None }
}

fn split_named(arg: &str) -> Option<(&str, &str)> {
    let bytes = arg.as_bytes();
    let mut depth = 0i32;
    let mut in_str = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'(' | b'{' | b'[' => depth += 1,
            b')' | b'}' | b']' => depth -= 1,
            b'=' if depth == 0 => {
                let prev = if i > 0 { bytes[i - 1] } else { 0 };
                let next = bytes.get(i + 1).copied().unwrap_or(0);
                if prev != b'=' && prev != b'!' && prev != b'<' && prev != b'>' && next != b'=' {
                    let key = arg[..i].trim();
                    if !key.is_empty() && key.bytes().all(is_ident_char) {
                        return Some((key, arg[i + 1..].trim()));
                    }
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

fn split_top_level_args(s: &str) -> Vec<&str> {
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut depth = 0i32;
    let mut in_str = false;
    let mut start = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'(' | b'{' | b'[' => depth += 1,
            b')' | b'}' | b']' => depth -= 1,
            b',' if depth == 0 => {
                let piece = s[start..i].trim();
                if !piece.is_empty() {
                    out.push(piece);
                }
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    let tail = s[start..].trim();
    if !tail.is_empty() {
        out.push(tail);
    }
    out
}

fn find_enclosing_decl_name(prefix: &str) -> Option<String> {
    // Search backwards through the last ~20 lines for `val Name: ImageVector` or `fun Name(...)`.
    for line in prefix.lines().rev().take(20) {
        let trimmed = line.trim();
        for kw in ["val ", "var ", "fun "] {
            if let Some(pos) = trimmed.find(kw) {
                let after = trimmed[pos + kw.len()..].trim_start();
                // Handle extension properties like `val Icons.Filled.Add: ImageVector`
                let ident_part: String =
                    after.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '.').collect();
                if let Some(last) = ident_part.rsplit('.').next()
                    && !last.is_empty()
                    && !last.starts_with('_')
                {
                    return Some(last.to_owned());
                }
            }
        }
    }
    None
}

fn find_matching_delim(bytes: &[u8], open_pos: usize, open: u8, close: u8) -> Option<usize> {
    let mut depth = 0i32;
    let mut in_str = false;
    let mut i = open_pos;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_str = true;
        } else if b == open {
            depth += 1;
        } else if b == close {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn strip_comments(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let mut i = 0usize;
    let mut block_depth = 0usize;
    let mut in_str = false;

    while i < bytes.len() {
        let b = bytes[i];
        let next = bytes.get(i + 1).copied().unwrap_or(0);

        if block_depth > 0 {
            if b == b'/' && next == b'*' {
                block_depth += 1;
                out.push_str("  ");
                i += 2;
            } else if b == b'*' && next == b'/' {
                block_depth -= 1;
                out.push_str("  ");
                i += 2;
            } else {
                out.push(if b == b'\n' { '\n' } else { ' ' });
                i += 1;
            }
            continue;
        }
        if in_str {
            if b == b'\\' && i + 1 < bytes.len() {
                out.push(b as char);
                out.push(bytes[i + 1] as char);
                i += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            let ch = src[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if b == b'/' && next == b'/' {
            while i < bytes.len() && bytes[i] != b'\n' {
                out.push(' ');
                i += 1;
            }
            continue;
        }
        if b == b'/' && next == b'*' {
            block_depth = 1;
            out.push_str("  ");
            i += 2;
            continue;
        }
        if b == b'"' {
            in_str = true;
        }
        let ch = src[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn byte_offset_to_line(src: &str, offset: usize) -> u32 {
    src[..offset.min(src.len())].bytes().filter(|&b| b == b'\n').count() as u32 + 1
}

fn fmt_num(v: f32) -> String {
    if (v - v.round()).abs() < 1e-4 {
        format!("{}", v.round() as i64)
    } else {
        let s = format!("{v:.3}");
        s.trim_end_matches('0').trim_end_matches('.').to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_image_vector_builder_to_svg() {
        let src = r#"
package me.example.icons
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.unit.dp

val About: ImageVector
    get() {
        return ImageVector.Builder(
            name = "About",
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = 24f,
            viewportHeight = 24f
        ).apply {
            path(fill = SolidColor(Color.White)) {
                moveTo(12f, 2f)
                quadTo(22f, 2f, 22f, 12f)
                lineTo(12f, 22f)
                close()
            }
        }.build()
    }
"#;
        let icons = parse_image_vectors_in_text(src, "About");
        assert_eq!(icons.len(), 1);
        assert_eq!(icons[0].name, "About");
        assert_eq!(icons[0].viewport_width, 24.0);
        assert_eq!(icons[0].path_count, 1);
        assert!(icons[0].svg.contains("viewBox=\"0 0 24 24\""));
        assert!(icons[0].svg.contains("fill=\"#FFFFFF\""));
        assert!(icons[0].svg.contains("M12 2 Q22 2 22 12 L12 22 Z"));
    }

    #[test]
    fn parses_named_args_arc_and_group_transforms() {
        let src = r#"
val Badge: ImageVector by lazy {
    ImageVector.Builder(
        defaultWidth = 48.0.dp,
        defaultHeight = 48.0.dp,
        viewportWidth = 48.0f,
        viewportHeight = 48.0f,
    ).apply {
        group(rotate = 90f, pivotX = 24f, pivotY = 24f) {
            path(
                fill = SolidColor(Color(0xFF1976D2)),
                stroke = SolidColor(Color(0x80000000)),
                strokeLineWidth = 2f,
                pathFillType = PathFillType.EvenOdd,
            ) {
                moveTo(x = 10.0f, y = 20.0f)
                arcToRelative(
                    a = 12.0f,
                    b = 12.0f,
                    theta = 0.0f,
                    isMoreThanHalf = false,
                    isPositiveArc = true,
                    dx1 = 24.0f,
                    dy1 = 0.0f,
                )
                close()
            }
        }
    }.build()
}
"#;
        let icons = parse_image_vectors_in_text(src, "Badge");
        assert_eq!(icons.len(), 1);
        assert_eq!(icons[0].name, "Badge");
        assert!(icons[0].svg.contains("rotate(90)"));
        assert!(icons[0].svg.contains("fill=\"#1976D2\""));
        assert!(icons[0].svg.contains("fill-rule=\"evenodd\""));
        assert!(icons[0].svg.contains("a12 12 0 0 1 24 0"));
    }

    #[test]
    fn parses_android_vector_drawable_xml_to_svg() {
        let xml = r##"
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <path
        android:fillColor="#FF1976D2"
        android:fillType="evenOdd"
        android:pathData="M12,2 L22,12 L12,22 Z" />
</vector>
"##;
        let icons = parse_vector_drawable_xml(xml, "ic_diamond");
        assert_eq!(icons.len(), 1);
        assert_eq!(icons[0].name, "ic_diamond");
        assert!(icons[0].svg.contains("viewBox=\"0 0 24 24\""));
        assert!(icons[0].svg.contains("fill=\"#1976D2\""));
        assert!(icons[0].svg.contains("fill-rule=\"evenodd\""));
        assert!(icons[0].svg.contains("M12,2 L22,12 L12,22 Z"));
    }
}
