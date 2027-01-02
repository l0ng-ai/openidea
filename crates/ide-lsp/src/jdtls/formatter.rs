use crate::types::FormatOptions;
use ide_core::editor_settings::LanguageCodeStyle;
use ide_core::settings::LanguageServerSettings;
use ide_core::{IdeResult, Pos, Range, TextEdit};
use ide_language::LanguageServerConfig;
use serde_json::json;
use std::path::Path;

const PROFILE: &str = "OpenIDEA IntelliJ IDEA";
const XML: &str = include_str!("intellij.xml");
const GENERATED_PROFILE: &str = "OpenIDEA Code Style";
const TAB_CHAR: &str = "org.eclipse.jdt.core.formatter.tabulation.char";
const TAB_SIZE: &str = "org.eclipse.jdt.core.formatter.tabulation.size";
const INDENT_SIZE: &str = "org.eclipse.jdt.core.formatter.indentation.size";
const LINE_SPLIT: &str = "org.eclipse.jdt.core.formatter.lineSplit";
/// `lineSplit` of the bundled profile and of jdtls' own formatter style.
const DEFAULT_LINE_SPLIT: u32 = 120;

/// The Tabs and Indents override and **Hard wrap at** as Eclipse formatter settings. The profile
/// must carry them: `indentation.size`, the per-level width, and the line width cannot come from
/// the format request, and an unset Indent follows the tab size, as in IDEA.
fn style_settings(style: &LanguageCodeStyle) -> Option<Vec<(&'static str, String)>> {
    let tab_char = style.use_tab.map(|tab| if tab { "tab" } else { "space" });
    let indent = style.indent.or(style.tab_size);
    let mut settings: Vec<(&'static str, String)> = Vec::new();
    if let Some(char) = tab_char {
        settings.push((TAB_CHAR, char.to_owned()));
    }
    if let Some(size) = style.tab_size {
        settings.push((TAB_SIZE, size.to_string()));
    }
    if let Some(size) = indent {
        settings.push((INDENT_SIZE, size.to_string()));
    }
    if let Some(columns) = style.hard_wrap_at.filter(|columns| *columns != DEFAULT_LINE_SPLIT) {
        settings.push((LINE_SPLIT, columns.to_string()));
    }
    (!settings.is_empty()).then_some(settings)
}

/// The file name of a generated profile. It names the values: jdtls reads a profile again only
/// when its URL changes.
fn profile_file(base: &str, settings: Option<&[(&'static str, String)]>) -> String {
    let mut name = base.to_owned();
    for (id, value) in settings.unwrap_or_default() {
        let key = match *id {
            TAB_CHAR => "",
            TAB_SIZE => "tab",
            INDENT_SIZE => "indent",
            _ => "wrap",
        };
        name.push_str(&format!("-{key}{value}"));
    }
    name + ".xml"
}

/// Java organize-imports thresholds as jdtls settings (IDEA's "Class count to use import with
/// '*'" and "Names count to use static import with '*'"). Unset ones are IDEA's defaults, 5 and 3:
/// jdtls' own are 99 (single imports), and it keeps a value it was sent until another one comes.
/// A threshold the server configuration sets explicitly is kept.
fn organize_imports_settings(style: Option<&LanguageCodeStyle>, inherited: &serde_json::Value) -> serde_json::Value {
    let explicit = |key: &str| inherited.pointer(&format!("/java/sources/organizeImports/{key}")).cloned();
    let class_count = style.and_then(|s| s.class_count_to_use_import_with_star).unwrap_or(5);
    let static_count = style.and_then(|s| s.names_count_to_use_static_import_with_star).unwrap_or(3);
    json!({
        "starThreshold": explicit("starThreshold").unwrap_or(json!(class_count)),
        "staticStarThreshold": explicit("staticStarThreshold").unwrap_or(json!(static_count)),
    })
}

/// `edits` without the indentation they give comments that start in the first column, as IDEA
/// keeps those there (KEEP_FIRST_COLUMN_COMMENT). JDT has options for it, but the formatter jdtls
/// creates always turns them off. Only with the IntelliJ IDEA profile.
pub(crate) fn keep_first_column_comments(
    config: &LanguageServerConfig,
    text: &str,
    edits: Vec<TextEdit>,
) -> Vec<TextEdit> {
    if config.name != "jdtls"
        || crate::handler::all_settings(config).pointer("/java/format/settings/profile") != Some(&json!(PROFILE))
    {
        return edits;
    }
    unindent_first_column_comments(text, edits)
}

fn unindent_first_column_comments(text: &str, edits: Vec<TextEdit>) -> Vec<TextEdit> {
    let lines: Vec<&str> = text.split('\n').collect();
    // Where the block comments that keep their first line keep the others too.
    let mut blocks: Vec<Range> = Vec::new();
    let mut out: Vec<TextEdit> = Vec::with_capacity(edits.len());
    for mut edit in edits {
        let start = edit.range.end;
        let line = lines.get(start.line as usize).copied().unwrap_or_default();
        // A Javadoc comment is formatted by its own rules.
        let block = line.starts_with("/*") && !line.starts_with("/**");
        if start.col == 0 && (block || line.starts_with("//")) {
            let kept = edit.new_text.trim_end_matches([' ', '\t']).len();
            if kept == 0 && edit.range.start.line == start.line || edit.new_text[..kept].ends_with('\n') {
                edit.new_text.truncate(kept);
                if block && let Some(end) = block_end(&lines, start) {
                    blocks.push(Range { start, end });
                }
            }
        }
        out.push(edit);
    }
    out.retain(|e| {
        !(e.range.start == e.range.end && e.new_text.is_empty())
            && !blocks.iter().any(|b| b.start < e.range.start && e.range.end <= b.end)
    });
    out
}

/// Where the block comment at `start` ends.
fn block_end(lines: &[&str], start: Pos) -> Option<Pos> {
    let first = start.line as usize;
    lines[first..].iter().enumerate().find_map(|(i, line)| {
        let from = if i == 0 { 2 } else { 0 };
        let end = from + line[from..].find("*/")? + 2;
        Some(Pos { line: (first + i) as u32, col: line[..end].encode_utf16().count() as u32 })
    })
}

fn patch_profile_xml(mut xml: String, settings: &[(&'static str, String)]) -> String {
    for (id, value) in settings {
        let marker = format!(r#"<setting id="{id}" value=""#);
        let Some(at) = xml.find(&marker) else { continue };
        let start = at + marker.len();
        let Some(end) = xml[start..].find('"') else { continue };
        xml.replace_range(start..start + end, value);
    }
    xml
}

/// A minimal Eclipse profile with just the override: unset keys keep jdtls's
/// built-in formatter defaults.
fn style_profile_xml(settings: &[(&'static str, String)]) -> String {
    let mut xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<profiles version="21">
  <profile kind="CodeFormatterProfile" name="{}" version="21">
"#,
        GENERATED_PROFILE
    );
    for (id, value) in settings {
        xml.push_str(&format!(r#"    <setting id="{id}" value="{value}"/>"#));
        xml.push('\n');
    }
    xml.push_str("  </profile>\n</profiles>\n");
    xml
}

/// Use the indentation and line width of the selected Eclipse profile as fallbacks. The width is a
/// setting of java-analyzer. The indentation is the one format requests start from
/// ([`format_request_options`]): as a setting it would also replace an indent chosen for a file.
/// java-analyzer applies explicit server settings and then the file's .editorconfig after both.
pub fn configure_java_analyzer_profile(
    cfg: &mut LanguageServerConfig,
    style: &LanguageCodeStyle,
    project_root: &Path,
) -> IdeResult<()> {
    if cfg.name != "java-analyzer" || cfg.settings.as_ref().is_some_and(|settings| !settings.is_object()) {
        return Ok(());
    }
    let custom;
    let xml = match style.formatter.as_deref() {
        Some("intellij") => XML,
        Some("custom") => {
            let path = style.formatter_path.as_deref().unwrap_or_default().trim();
            if path.is_empty() {
                return Err(ide_core::IdeError::invalid("Choose an Eclipse formatter XML file."));
            }
            let path = project_root.join(path);
            if !path.is_file() {
                return Err(ide_core::IdeError::invalid(format!("Not a formatter XML file: {}", path.display())));
            }
            custom = std::fs::read_to_string(path)?;
            &custom
        }
        _ => return Ok(()),
    };
    let mut profile = java_analyzer_profile_style(xml)?;
    if style.formatter.as_deref() == Some("intellij") {
        profile.use_tab = style.use_tab.or(profile.use_tab);
        profile.indent = style.indent.or(style.tab_size).or(profile.indent);
        profile.tab_size = style.tab_size.or(profile.tab_size);
    }
    let inherited = crate::handler::all_settings(cfg);
    let mut layer = json!({});
    if let Some(columns) = profile.hard_wrap_at {
        let named = inherited.get("format").is_some_and(|format| {
            format
                .as_object()
                .is_none_or(|format| format.keys().any(|key| key.trim().eq_ignore_ascii_case("max_line_length")))
        });
        if !named {
            layer["format"]["max_line_length"] = json!(columns);
        }
    }
    if let Some(tab) = profile.use_tab {
        layer["openidea"]["format"]["insertSpaces"] = json!(!tab);
    }
    // As in the editor's requests: with tabs the tab size, with spaces the indent.
    if let Some(size) = if profile.use_tab == Some(true) { profile.tab_size } else { profile.indent } {
        layer["openidea"]["format"]["tabSize"] = json!(size);
    }
    crate::handler::merge(cfg.settings.get_or_insert_with(|| json!({})), layer);
    Ok(())
}

/// LSP `FormattingOptions` of a request to the server `config` starts: the indentation of
/// java-analyzer's selected profile, else the asked one. An indent chosen for the file is kept.
pub(crate) fn format_request_options(config: &LanguageServerConfig, options: &FormatOptions) -> serde_json::Value {
    let mut request = json!({ "tabSize": options.tab_size, "insertSpaces": options.insert_spaces });
    if config.name == "java-analyzer"
        && !options.indent_chosen
        && let Some(profile) = config.settings.as_ref().and_then(|settings| settings.pointer("/openidea/format"))
    {
        crate::handler::merge(&mut request, profile.clone());
    }
    request
}

/// What java-analyzer can use of an Eclipse profile.
fn java_analyzer_profile_style(xml: &str) -> IdeResult<LanguageCodeStyle> {
    let document = roxmltree::Document::parse(xml)
        .map_err(|err| ide_core::IdeError::invalid(format!("Invalid Eclipse formatter XML: {err}")))?;
    let root = document.root_element();
    let profile = if root.has_tag_name("profile") {
        Some(root)
    } else {
        root.children().find(|node| {
            node.has_tag_name("profile") && node.attribute("kind").is_none_or(|kind| kind == "CodeFormatterProfile")
        })
    }
    .ok_or_else(|| ide_core::IdeError::invalid("No Eclipse formatter profile found."))?;
    let mut options = std::collections::HashMap::new();
    for node in profile.children().filter(|node| node.has_tag_name("setting")) {
        if let (Some(id), Some(value)) = (node.attribute("id"), node.attribute("value")) {
            options.insert(id, value);
        }
    }
    let number = |id: &str| options.get(id)?.trim().parse::<u32>().ok().filter(|size| *size > 0);
    let tab = options.get(TAB_CHAR).map(|value| value.trim());
    let tab_size = number(TAB_SIZE);
    Ok(LanguageCodeStyle {
        // java-analyzer supports tabs, but not Eclipse's mixed indentation mode.
        use_tab: match tab {
            Some("space") => Some(false),
            Some("tab") => Some(true),
            _ => None,
        },
        tab_size,
        // JDT uses tabulation.size as the indent width except in mixed mode.
        indent: if tab == Some("mixed") { number(INDENT_SIZE) } else { tab_size },
        hard_wrap_at: number(LINE_SPLIT),
        ..Default::default()
    })
}

/// Protocol settings only: switching profiles reaches a running jdtls through
/// didChangeConfiguration. Explicit language-server settings are applied later.
pub fn configure_formatter(
    cfg: &mut LanguageServerConfig,
    style: Option<&LanguageCodeStyle>,
    project_root: &Path,
    data_dir: &Path,
    overrides: Option<&LanguageServerSettings>,
) -> IdeResult<()> {
    if cfg.name != "jdtls" {
        return Ok(());
    }
    // jdtls retains omitted preferences. Send empty values when returning to
    // Default, while preserving any profile from the base server configuration.
    let inherited = crate::handler::all_settings(cfg);
    let defaults = json!({
        "url": inherited.pointer("/java/format/settings/url").cloned().unwrap_or(json!("")),
        "profile": inherited.pointer("/java/format/settings/profile").cloned().unwrap_or(json!("")),
    });
    let mut settings = cfg.settings.take().unwrap_or_else(|| json!({}));
    settings["java"]["format"]["settings"] = formatter_overrides(defaults, overrides);
    settings["java"]["sources"]["organizeImports"] = organize_imports_settings(style, &inherited);
    cfg.settings = Some(settings);
    let Some(style) = style else { return Ok(()) };
    let overridden = style_settings(style);
    let (path, profile) = match style.formatter.as_deref() {
        Some("intellij") => {
            let path = data_dir.join("lsp/jdtls").join(profile_file("intellij", overridden.as_deref()));
            std::fs::create_dir_all(path.parent().unwrap())?;
            let xml = match overridden {
                Some(overridden) => patch_profile_xml(XML.to_owned(), &overridden),
                None => XML.to_owned(),
            };
            if std::fs::read_to_string(&path).ok().as_deref() != Some(xml.as_str()) {
                ide_vfs::write_atomic(&path, xml.as_bytes())?;
            }
            (path, PROFILE)
        }
        Some("custom") => {
            let value = style.formatter_path.as_deref().unwrap_or_default().trim();
            if value.is_empty() {
                return Err(ide_core::IdeError::invalid("Choose an Eclipse formatter XML file."));
            }
            let path = project_root.join(value);
            // Fail without poisoning the server launch; code intelligence remains available.
            std::fs::File::open(&path).map_err(|error| {
                let path = path.display();
                ide_core::IdeError::invalid(format!("Cannot read Java formatter XML {path}: {error}"))
            })?;
            if !path.is_file() {
                return Err(ide_core::IdeError::invalid(format!("Not a formatter XML file: {}", path.display())));
            }
            // The user's profile defines the style; the override stays editor-only.
            (path, "")
        }
        _ => {
            // Default formatter: with an override, hand jdtls a minimal generated profile
            // carrying it — the format request cannot set indentation.size or the line
            // width. Without an override the built-in style stays.
            let Some(overridden) = overridden else { return Ok(()) };
            let path = data_dir.join("lsp/jdtls").join(profile_file("style", Some(&overridden)));
            std::fs::create_dir_all(path.parent().unwrap())?;
            let xml = style_profile_xml(&overridden);
            if std::fs::read_to_string(&path).ok().as_deref() != Some(xml.as_str()) {
                ide_vfs::write_atomic(&path, xml.as_bytes())?;
            }
            (path, GENERATED_PROFILE)
        }
    };
    let mut settings = cfg.settings.take().unwrap_or_else(|| json!({}));
    settings["java"]["format"]["settings"] = formatter_overrides(
        json!({
            "url": crate::uri::path_to_uri_string(&path),
            "profile": profile,
        }),
        overrides,
    );
    cfg.settings = Some(settings);
    Ok(())
}

fn formatter_overrides(mut format: serde_json::Value, overrides: Option<&LanguageServerSettings>) -> serde_json::Value {
    if let Some(overrides) = overrides {
        // all_settings merges protocol settings over initializationOptions.
        // Mirror explicit formatter keys so generated protocol values cannot
        // accidentally mask an advanced initializationOptions override.
        for layer in [
            overrides.initialization_options.as_ref().and_then(|v| v.pointer("/settings/java/format/settings")),
            overrides.settings.as_ref().and_then(|v| v.pointer("/settings/java/format/settings")),
            overrides.settings.as_ref().and_then(|v| v.pointer("/java/format/settings")),
        ]
        .into_iter()
        .flatten()
        {
            for key in ["url", "profile"] {
                if let Some(value) = layer.get(key) {
                    format[key] = value.clone();
                }
            }
        }
    }
    format
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(name: &str) -> LanguageServerConfig {
        serde_json::from_value(json!({"name": name, "command": name})).unwrap()
    }

    /// The options of a format request made with 3 spaces.
    fn requested(cfg: &LanguageServerConfig, indent_chosen: bool) -> serde_json::Value {
        let options = FormatOptions {
            tab_size: 3,
            insert_spaces: true,
            on_save: false,
            tool: None,
            lsp_only: false,
            indent_chosen,
        };
        format_request_options(cfg, &options)
    }

    #[test]
    fn java_analyzer_reads_selected_profile_and_leaves_default_unchanged() {
        let project = tempfile::tempdir().unwrap();
        let mut cfg = config("java-analyzer");
        let intellij = LanguageCodeStyle { formatter: Some("intellij".into()), ..Default::default() };
        configure_java_analyzer_profile(&mut cfg, &intellij, project.path()).unwrap();
        assert_eq!(crate::handler::all_settings(&cfg), json!({"format": {"max_line_length": 120}}));
        assert_eq!(requested(&cfg, false), json!({"tabSize": 4, "insertSpaces": true}));
        assert_eq!(requested(&cfg, true), json!({"tabSize": 3, "insertSpaces": true}));

        // Code Style › Java › Tabs and Indents goes over the bundled profile.
        for (style, indent) in [
            (json!({"indent": 2, "tabSize": 8}), json!({"tabSize": 2, "insertSpaces": true})),
            (json!({"tabSize": 2}), json!({"tabSize": 2, "insertSpaces": true})),
            (json!({"useTab": true, "indent": 2, "tabSize": 8}), json!({"tabSize": 8, "insertSpaces": false})),
        ] {
            let mut style: LanguageCodeStyle = serde_json::from_value(style).unwrap();
            style.formatter = Some("intellij".into());
            let mut cfg = config("java-analyzer");
            configure_java_analyzer_profile(&mut cfg, &style, project.path()).unwrap();
            assert_eq!(requested(&cfg, false), indent);
        }

        let xml = format!(
            r#"<profiles><profile kind="CodeFormatterProfile">
            <setting value="tab" id="{TAB_CHAR}"/>
            <setting id="{TAB_SIZE}" value="2"/>
            <setting id="{LINE_SPLIT}" value="88"/>
            <setting id="org.eclipse.jdt.core.formatter.comment.format_javadoc_comments" value="true"/>
        </profile></profiles>"#
        );
        std::fs::write(project.path().join("style.xml"), xml).unwrap();
        let custom = LanguageCodeStyle {
            formatter: Some("custom".into()),
            formatter_path: Some("style.xml".into()),
            ..Default::default()
        };
        let mut cfg = config("java-analyzer");
        configure_java_analyzer_profile(&mut cfg, &custom, project.path()).unwrap();
        assert_eq!(crate::handler::all_settings(&cfg), json!({"format": {"max_line_length": 88}}));
        assert_eq!(requested(&cfg, false), json!({"tabSize": 2, "insertSpaces": false}));
        assert_eq!(requested(&cfg, true), json!({"tabSize": 3, "insertSpaces": true}));

        let mut cfg = config("java-analyzer");
        configure_java_analyzer_profile(&mut cfg, &LanguageCodeStyle::default(), project.path()).unwrap();
        assert_eq!(cfg.settings, None);
        assert_eq!(requested(&cfg, false), json!({"tabSize": 3, "insertSpaces": true}));
        std::fs::write(project.path().join("style.xml"), "<profiles>").unwrap();
        assert!(configure_java_analyzer_profile(&mut cfg, &custom, project.path()).is_err());
        assert_eq!(cfg.settings, None);
    }

    #[test]
    fn java_analyzer_profile_does_not_override_explicit_server_settings() {
        let mut cfg: LanguageServerConfig = serde_json::from_value(json!({
            "name": "java-analyzer", "command": "java-analyzer",
            "initialization-options": {"format": {" MAX_LINE_LENGTH ": "off", "indent_size": 3}},
            "settings": {"format": {"Indent_Style": "tab", "ij_java_keep_line_breaks": false}},
        }))
        .unwrap();
        let before = crate::handler::all_settings(&cfg);
        let style = LanguageCodeStyle { formatter: Some("intellij".into()), ..Default::default() };
        configure_java_analyzer_profile(&mut cfg, &style, Path::new(".")).unwrap();
        assert_eq!(crate::handler::all_settings(&cfg), before);
        assert_eq!(before["format"]["indent_size"], 3);
    }

    #[test]
    fn comments_in_the_first_column_stay_there() {
        let text = "class A {\n  void f() {\n//  x();\n/*\n kept\n*/\n  int a;\n/** doc */\n  int b; // c\n  }\n}\n";
        let edit = |from: (u32, u32), to: (u32, u32), new_text: &str| TextEdit {
            range: Range { start: Pos { line: from.0, col: from.1 }, end: Pos { line: to.0, col: to.1 } },
            new_text: new_text.into(),
        };
        let edits = vec![
            edit((1, 12), (2, 0), "\n        "),
            edit((2, 8), (3, 0), "\n        "),
            edit((3, 2), (4, 0), "\n        "),
            edit((4, 5), (5, 0), "\n        "),
            edit((5, 2), (6, 2), "\n        "),
            edit((6, 8), (7, 0), "\n        "),
            edit((8, 2), (8, 2), "      "),
        ];
        let mut document = ide_text::Document::new(text);
        document.apply_edits(&unindent_first_column_comments(text, edits)).unwrap();
        assert_eq!(
            document.text(),
            "class A {\n  void f() {\n//  x();\n/*\n kept\n*/\n        int a;\n        /** doc */\n        int b; // c\n  }\n}\n"
        );
        // An edit that only inserts the indentation goes away.
        let inserted = vec![edit((2, 0), (2, 0), "        ")];
        assert_eq!(unindent_first_column_comments(text, inserted), []);
    }

    #[test]
    fn profiles_resolve_paths_preserve_settings_and_leave_other_servers_alone() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project with 空格");
        let data = dir.path().join("data");
        std::fs::create_dir_all(&root).unwrap();
        let custom = root.join("style.xml");
        std::fs::write(&custom, XML).unwrap();
        for name in ["jdtls", "rust-analyzer"] {
            for mode in ["default", "intellij", "custom", "unknown"] {
                let mut cfg = LanguageServerConfig {
                    name: name.into(),
                    settings: Some(json!({"java": {"autobuild": {"enabled": false}}})),
                    ..config(name)
                };
                let initial = cfg.clone();
                let style = LanguageCodeStyle {
                    formatter: Some(mode.into()),
                    formatter_path: Some("style.xml".into()),
                    ..Default::default()
                };
                configure_formatter(&mut cfg, Some(&style), &root, &data, None).unwrap();
                if name != "jdtls" {
                    assert_eq!(cfg, initial);
                    continue;
                }
                let settings = crate::handler::all_settings(&cfg);
                if !["intellij", "custom"].contains(&mode) {
                    assert_eq!(settings["java"]["format"]["settings"], json!({"url": "", "profile": ""}));
                    continue;
                }
                let path = if mode == "custom" { custom.clone() } else { data.join("lsp/jdtls/intellij.xml") };
                assert_eq!(settings["java"]["format"]["settings"]["url"], crate::uri::path_to_uri_string(&path));
                assert_eq!(
                    settings["java"]["format"]["settings"]["profile"],
                    if mode == "custom" { "" } else { PROFILE }
                );
                assert_eq!(settings["java"]["autobuild"]["enabled"], false);
                assert_eq!(std::fs::read_to_string(path).unwrap(), XML);
            }
        }
    }

    #[test]
    fn tabs_and_indents_override_reaches_the_formatter_profile() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        let data = dir.path().join("data");
        std::fs::create_dir_all(&root).unwrap();

        // The IntelliJ profile is the bundled XML with the override patched in.
        let mut cfg = config("jdtls");
        let style = LanguageCodeStyle {
            formatter: Some("intellij".into()),
            use_tab: Some(true),
            tab_size: Some(1),
            indent: Some(1),
            ..Default::default()
        };
        configure_formatter(&mut cfg, Some(&style), &root, &data, None).unwrap();
        let settings = crate::handler::all_settings(&cfg)["java"]["format"]["settings"].clone();
        assert_eq!(settings["profile"], PROFILE);
        let patched = std::fs::read_to_string(data.join("lsp/jdtls/intellij-tab-tab1-indent1.xml")).unwrap();
        assert!(patched.contains(&format!(r#"<setting id="{TAB_CHAR}" value="tab"/>"#)));
        assert!(patched.contains(&format!(r#"<setting id="{TAB_SIZE}" value="1"/>"#)));
        assert!(patched.contains(&format!(r#"<setting id="{INDENT_SIZE}" value="1"/>"#)));

        // The default formatter gets a minimal generated profile.
        let mut cfg = config("jdtls");
        let style = LanguageCodeStyle { use_tab: Some(false), tab_size: Some(2), ..Default::default() };
        configure_formatter(&mut cfg, Some(&style), &root, &data, None).unwrap();
        let settings = crate::handler::all_settings(&cfg)["java"]["format"]["settings"].clone();
        let path = data.join("lsp/jdtls/style-space-tab2-indent2.xml");
        assert_eq!(settings["url"], crate::uri::path_to_uri_string(&path));
        assert_eq!(settings["profile"], GENERATED_PROFILE);
        let xml = std::fs::read_to_string(&path).unwrap();
        assert!(xml.contains(&format!(r#"<setting id="{TAB_CHAR}" value="space"/>"#)));
        // An unset Indent follows the tab size, as in IDEA.
        assert!(xml.contains(&format!(r#"<setting id="{INDENT_SIZE}" value="2"/>"#)));

        // Only Indent: the bundled tab settings stay.
        let mut cfg = config("jdtls");
        let style = LanguageCodeStyle { formatter: Some("intellij".into()), indent: Some(2), ..Default::default() };
        configure_formatter(&mut cfg, Some(&style), &root, &data, None).unwrap();
        let patched = std::fs::read_to_string(data.join("lsp/jdtls/intellij-indent2.xml")).unwrap();
        assert!(patched.contains(&format!(r#"<setting id="{INDENT_SIZE}" value="2"/>"#)));
        assert!(patched.contains(&format!(r#"<setting id="{TAB_CHAR}" value="space"/>"#)));
        assert!(patched.contains(&format!(r#"<setting id="{TAB_SIZE}" value="4"/>"#)));
    }

    #[test]
    fn hard_wrap_reaches_the_formatter_profile() {
        let dir = tempfile::tempdir().unwrap();
        let configured = |formatter: Option<&str>, columns: u32| {
            let mut cfg = config("jdtls");
            let style = LanguageCodeStyle {
                formatter: formatter.map(Into::into),
                hard_wrap_at: Some(columns),
                ..Default::default()
            };
            configure_formatter(&mut cfg, Some(&style), dir.path(), dir.path(), None).unwrap();
            crate::handler::all_settings(&cfg)["java"]["format"]["settings"].clone()
        };
        for (formatter, file) in [(None, "style-wrap160.xml"), (Some("intellij"), "intellij-wrap160.xml")] {
            let path = dir.path().join("lsp/jdtls").join(file);
            assert_eq!(configured(formatter, 160)["url"], crate::uri::path_to_uri_string(&path));
            let xml = std::fs::read_to_string(&path).unwrap();
            assert!(xml.contains(&format!(r#"<setting id="{LINE_SPLIT}" value="160"/>"#)));
            // Another width is another file, which is what makes a running jdtls read it.
            assert_ne!(configured(formatter, 100)["url"], crate::uri::path_to_uri_string(&path));
        }
        assert_eq!(configured(None, 120), json!({"url": "", "profile": ""}));
        let bundled = dir.path().join("lsp/jdtls/intellij.xml");
        assert_eq!(configured(Some("intellij"), 120)["url"], crate::uri::path_to_uri_string(&bundled));
        assert_eq!(std::fs::read_to_string(bundled).unwrap(), XML);
    }

    #[test]
    fn tabs_and_indents_override_leaves_custom_profiles_alone() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let custom = root.join("style.xml");
        std::fs::write(&custom, XML).unwrap();
        let mut cfg = config("jdtls");
        let style = LanguageCodeStyle {
            formatter: Some("custom".into()),
            formatter_path: Some("style.xml".into()),
            use_tab: Some(true),
            tab_size: Some(1),
            indent: Some(1),
            ..Default::default()
        };
        configure_formatter(&mut cfg, Some(&style), &root, dir.path(), None).unwrap();
        assert_eq!(std::fs::read_to_string(&custom).unwrap(), XML);
    }

    #[test]
    fn unavailable_custom_paths_are_nonfatal_and_do_not_set_launch_error() {
        let dir = tempfile::tempdir().unwrap();
        for path in ["", "missing.xml", "."] {
            let mut cfg = config("jdtls");
            let style = LanguageCodeStyle {
                formatter: Some("custom".into()),
                formatter_path: Some(path.into()),
                ..Default::default()
            };
            assert!(configure_formatter(&mut cfg, Some(&style), dir.path(), dir.path(), None).is_err());
            assert!(cfg.launch_error.is_none());
            assert_eq!(crate::handler::all_settings(&cfg)["java"]["format"]["settings"]["url"], "");
        }
    }

    #[test]
    fn organize_imports_thresholds_default_to_idea_and_keep_explicit_server_settings() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let imports = |cfg: &LanguageServerConfig| {
            crate::handler::all_settings(cfg)["java"]["sources"]["organizeImports"].clone()
        };

        let mut cfg = config("jdtls");
        let style = LanguageCodeStyle {
            class_count_to_use_import_with_star: Some(7),
            names_count_to_use_static_import_with_star: Some(4),
            ..Default::default()
        };
        configure_formatter(&mut cfg, Some(&style), &root, dir.path(), None).unwrap();
        assert_eq!(imports(&cfg), json!({"starThreshold": 7, "staticStarThreshold": 4}));

        // Unset: IDEA's 5 and 3, not jdtls' 99 (#6026).
        let mut cfg = config("jdtls");
        let style = LanguageCodeStyle { names_count_to_use_static_import_with_star: Some(2), ..Default::default() };
        configure_formatter(&mut cfg, Some(&style), &root, dir.path(), None).unwrap();
        assert_eq!(imports(&cfg), json!({"starThreshold": 5, "staticStarThreshold": 2}));
        let mut cfg = config("jdtls");
        configure_formatter(&mut cfg, None, &root, dir.path(), None).unwrap();
        assert_eq!(imports(&cfg), json!({"starThreshold": 5, "staticStarThreshold": 3}));

        // A threshold set in the server configuration wins.
        let mut cfg = config("jdtls");
        cfg.settings = Some(json!({"java": {"sources": {"organizeImports": {"starThreshold": 99}}}}));
        configure_formatter(&mut cfg, Some(&style), &root, dir.path(), None).unwrap();
        assert_eq!(imports(&cfg), json!({"starThreshold": 99, "staticStarThreshold": 2}));

        let mut cfg = config("rust-analyzer");
        configure_formatter(&mut cfg, None, &root, dir.path(), None).unwrap();
        assert!(crate::handler::all_settings(&cfg)["java"].is_null());
    }

    #[test]
    fn default_keeps_explicit_server_configuration_and_custom_accepts_absolute_paths() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("custom.xml");
        std::fs::write(&path, XML).unwrap();
        let mut cfg = config("jdtls");
        cfg.initialization_options = Some(
            toml::Value::try_from(json!({
                "settings": {"java": {"format": {"settings": {"url": "existing.xml", "profile": "Existing"}}}}
            }))
            .unwrap(),
        );
        configure_formatter(&mut cfg, None, dir.path(), dir.path(), None).unwrap();
        assert_eq!(
            crate::handler::all_settings(&cfg)["java"]["format"]["settings"],
            json!({"url": "existing.xml", "profile": "Existing"})
        );
        let style = LanguageCodeStyle {
            formatter: Some("custom".into()),
            formatter_path: Some(path.to_string_lossy().into_owned()),
            ..Default::default()
        };
        configure_formatter(&mut cfg, Some(&style), &dir.path().join("different-root"), dir.path(), None).unwrap();
        assert_eq!(
            crate::handler::all_settings(&cfg)["java"]["format"]["settings"]["url"],
            crate::uri::path_to_uri_string(&path)
        );
    }
    #[test]
    fn advanced_formatter_options_win_for_each_profile_and_protocol_layer() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("custom.xml"), XML).unwrap();
        for mode in ["default", "intellij", "custom"] {
            for layer in ["initialization", "wrapped", "direct"] {
                let mut overrides = LanguageServerSettings {
                    initialization_options: Some(json!({"settings": {"java": {"format": {"settings": {
                        "url": "advanced.xml", "profile": "Advanced"
                    }}}}})),
                    ..Default::default()
                };
                if layer != "initialization" {
                    let value = json!({"java": {"format": {"settings": {"profile": "Protocol"}}}});
                    overrides.settings = Some(if layer == "wrapped" { json!({"settings": value}) } else { value });
                }
                let mut cfg = config("jdtls");
                let style = LanguageCodeStyle {
                    formatter: Some(mode.into()),
                    formatter_path: Some("custom.xml".into()),
                    ..Default::default()
                };
                configure_formatter(&mut cfg, Some(&style), dir.path(), dir.path(), Some(&overrides)).unwrap();
                assert_eq!(
                    crate::handler::all_settings(&cfg)["java"]["format"]["settings"],
                    json!({
                        "url": "advanced.xml",
                        "profile": if layer == "initialization" { "Advanced" } else { "Protocol" },
                    })
                );
            }
        }
    }
}
