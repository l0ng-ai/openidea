//! Editor › Code Style › JavaScript / TypeScript (Spaces, Punctuation, Imports) as the TypeScript
//! servers' `typescript.format.*` / `typescript.preferences.*` settings (`javascript.*` for
//! JavaScript and JSX). tsserver applies them to Reformat Code and to the code it writes:
//! quick fixes, auto-imports, refactorings and organize imports.
//! Editor › Inlay Hints › JavaScript and TypeScript types as their variable and field type hint preferences.

use ide_core::editor_settings::LanguageCodeStyle;
use ide_core::settings::Settings;
use ide_language::LanguageServerConfig;
use ide_workspace::EditorConfig;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::Path;

const SERVERS: [&str; 3] = ["vtsls", "typescript-language-server", "web-ls"];

/// tsserver's space options the Spaces tab sets, with the IntelliJ `.editorconfig` property
/// (`ij_<language>_<name>`) that sets the same thing.
const SPACES: [(&str, Option<&str>); 14] = [
    ("insertSpaceAfterCommaDelimiter", Some("space_after_comma")),
    ("insertSpaceAfterSemicolonInForStatements", Some("space_after_semicolon")),
    ("insertSpaceBeforeAndAfterBinaryOperators", None),
    ("insertSpaceAfterKeywordsInControlFlowStatements", None),
    ("insertSpaceAfterFunctionKeywordForAnonymousFunctions", Some("space_before_function_left_parenth")),
    ("insertSpaceBeforeFunctionParenthesis", Some("space_before_method_parentheses")),
    ("insertSpaceAfterConstructor", None),
    ("insertSpaceAfterOpeningAndBeforeClosingNonemptyParenthesis", None),
    ("insertSpaceAfterOpeningAndBeforeClosingNonemptyBrackets", Some("spaces_within_brackets")),
    ("insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces", Some("spaces_within_object_literal_braces")),
    ("insertSpaceAfterOpeningAndBeforeClosingEmptyBraces", None),
    ("insertSpaceAfterOpeningAndBeforeClosingTemplateStringBraces", Some("spaces_within_interpolation_expressions")),
    ("insertSpaceAfterOpeningAndBeforeClosingJsxExpressionBraces", None),
    ("insertSpaceAfterTypeAssertion", None),
];

/// Adds the code style of JavaScript and TypeScript to a TypeScript server's settings. A file's
/// `.editorconfig` comes first, as in the editor (resolved for the server root's `index.ts` /
/// `index.js`: the servers take one configuration per project); the server's own settings win.
pub fn configure(cfg: &mut LanguageServerConfig, server_root: &Path, settings: &Settings) {
    if !SERVERS.contains(&cfg.name.as_str()) {
        return;
    }
    let code_style = &settings.editor.code_style;
    let editorconfig = code_style.editorconfig.then(EditorConfig::new);
    let mut layer = Map::new();
    for (language, ext) in [("typescript", "ts"), ("javascript", "js")] {
        let pairs = editorconfig
            .as_ref()
            .and_then(|e| e.resolve_pairs(&server_root.join(format!("index.{ext}"))))
            .unwrap_or_default();
        let web_root = (cfg.name == "web-ls").then_some(server_root);
        let section = section(language, code_style.languages.get(language), &pairs, web_root);
        layer.insert(language.into(), Value::Object(section));
    }
    let mut merged = Value::Object(layer);
    if let Some(own) = cfg.settings.take() {
        ide_sdk::apply::merge(&mut merged, own);
    }
    cfg.settings = Some(merged);
}

/// The servers' inferred variable and field type hints, on while Editor › Inlay Hints shows types
/// and JavaScript and TypeScript types (both on by default, as in WebStorm). Sent either way, so a
/// change reaches a running server; the server's own settings win. web-ls also gets the parameter
/// name and enum value hints vtsls has in its language definition.
pub fn configure_inlay_hints(cfg: &mut LanguageServerConfig, settings: &Settings) {
    let inlay = &settings.editor.inlay;
    let on = inlay.types && inlay.js_ts_types;
    // vtsls and web-ls read VS Code's names, typescript-language-server tsserver's.
    let hints = match cfg.name.as_str() {
        "vtsls" | "web-ls" => {
            json!({ "variableTypes": { "enabled": on }, "propertyDeclarationTypes": { "enabled": on } })
        }
        "typescript-language-server" => {
            json!({ "includeInlayVariableTypeHints": on, "includeInlayPropertyDeclarationTypeHints": on })
        }
        _ => return,
    };
    // Here because one web-ls serves every web language with the settings of the one that starts it.
    // `editor`, with tsserver's names, is what it reads first: every other setting wins.
    if cfg.name == "web-ls" {
        let defaults = json!({ "editor": {
            "includeInlayParameterNameHints": "all",
            "includeInlayParameterNameHintsWhenArgumentMatchesName": false,
            "includeInlayVariableTypeHintsWhenTypeMatchesName": false,
            "includeInlayEnumMemberValueHints": true,
        } });
        let own = cfg.initialization_options.take().and_then(|own| serde_json::to_value(own).ok());
        ide_sdk::apply::merge_init_options(cfg, defaults);
        if let Some(own) = own {
            ide_sdk::apply::merge_init_options(cfg, own);
        }
    }
    let mut merged = json!({ "typescript": { "inlayHints": hints }, "javascript": { "inlayHints": hints } });
    if let Some(own) = cfg.settings.take() {
        ide_sdk::apply::merge(&mut merged, own);
    }
    cfg.settings = Some(merged);
}

/// The `format` and `preferences` of one language's section.
fn section(
    language: &str,
    style: Option<&LanguageCodeStyle>,
    editorconfig: &HashMap<String, String>,
    web_root: Option<&Path>,
) -> Map<String, Value> {
    let get = |key: &str| editorconfig.get(key).map(|v| v.to_ascii_lowercase());
    let flag = |name: &str| match get(&format!("ij_{language}_{name}")).as_deref() {
        Some("true") => Some(true),
        Some("false") => Some(false),
        _ => None,
    };
    let pick = |value: Option<&String>, allowed: &[&str]| value.filter(|v| allowed.contains(&v.as_str())).cloned();

    let mut format = Map::new();
    for (key, ij) in SPACES {
        if let Some(on) = ij.and_then(flag).or_else(|| style.and_then(|s| s.spaces.get(key).copied())) {
            format.insert(key.into(), json!(on));
        }
    }
    let semicolons = flag("use_semicolon_after_statement")
        .map(|on| if on { "insert" } else { "remove" }.to_owned())
        .or_else(|| pick(style.and_then(|s| s.semicolons.as_ref()), &["ignore", "insert", "remove"]));
    if let Some(semicolons) = semicolons {
        format.insert("semicolons".into(), json!(semicolons));
    }
    let quotes = pick(get("quote_type").as_ref(), &["auto", "single", "double"])
        .or_else(|| flag("use_double_quotes").map(|on| if on { "double" } else { "single" }.to_owned()))
        .or_else(|| pick(style.and_then(|s| s.quotes.as_ref()), &["auto", "single", "double"]));

    let mut section = Map::new();
    if !format.is_empty() {
        section.insert("format".into(), Value::Object(format));
    }
    // vtsls reads VS Code's names (`quoteStyle`, `importModuleSpecifier`), typescript-language-server
    // tsserver's (`quotePreference`, `importModuleSpecifierPreference`).
    let mut preferences = Map::new();
    if let Some(quotes) = quotes {
        preferences.insert("quoteStyle".into(), json!(quotes));
        preferences.insert("quotePreference".into(), json!(quotes));
    }
    let paths = ["shortest", "relative", "non-relative", "project-relative"];
    if let Some(paths) = pick(style.and_then(|s| s.import_module_specifier.as_ref()), &paths) {
        preferences.insert("importModuleSpecifier".into(), json!(paths));
        preferences.insert("importModuleSpecifierPreference".into(), json!(paths));
    }
    let endings = ["auto", "minimal", "index", "js"];
    if let Some(ending) = pick(style.and_then(|s| s.import_module_specifier_ending.as_ref()), &endings) {
        preferences.insert("importModuleSpecifierEnding".into(), json!(ending));
    }
    // Sent even when empty: vtsls has no default for these, so a list left out keeps tsserver's
    // previous one, and clearing it would only apply after a restart. `[]` excludes nothing.
    let none = Vec::new();
    let patterns = style.map_or(&none, |s| &s.auto_import_file_exclude_patterns);
    let regexes = style.map_or(&none, |s| &s.auto_import_specifier_exclude_regexes);
    let patterns = match web_root {
        Some(root) => json!(patterns.iter().map(|p| absolute_glob(root, p)).collect::<Vec<_>>()),
        None => json!(patterns),
    };
    preferences.insert("autoImportFileExcludePatterns".into(), patterns);
    preferences.insert("autoImportSpecifierExcludeRegexes".into(), json!(regexes));
    section.insert("preferences".into(), Value::Object(preferences));
    section
}

/// web-ls matches globs against absolute paths with no base directory. Expands `pattern` as
/// vtsls does: `./` and `../` start at the project, anything else matches at any depth.
fn absolute_glob(root: &Path, pattern: &str) -> String {
    let slashed = |p: &Path| p.to_string_lossy().replace('\\', "/");
    let pattern = pattern.replace('\\', "/");
    if Path::new(&pattern).is_absolute() {
        return pattern;
    }
    if pattern.split('/').next().is_some_and(|first| matches!(first, "." | "..")) {
        return slashed(&root.join(pattern));
    }
    let top = root.ancestors().last().map(slashed).unwrap_or_default();
    let any_depth = if pattern.starts_with('*') { "" } else { "**/" };
    format!("{top}{any_depth}{pattern}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(name: &str) -> LanguageServerConfig {
        serde_json::from_value(json!({ "name": name, "command": name })).unwrap()
    }

    #[test]
    fn web_ls_gets_the_exclusions_vtsls_would_apply() {
        let (top, root) = if cfg!(windows) { ("C:/", "C:\\work\\app") } else { ("/", "/work/app") };
        let glob = |pattern: &str| absolute_glob(Path::new(root), pattern);
        assert_eq!(glob("**/index.ts"), format!("{top}**/index.ts"));
        assert_eq!(glob("components/index.ts"), format!("{top}**/components/index.ts"));
        assert_eq!(glob("node_modules\\lodash"), format!("{top}**/node_modules/lodash"));
        assert_eq!(glob("./src/index.ts"), format!("{top}work/app/./src/index.ts"));
        assert_eq!(glob("../lib/**"), format!("{top}work/app/../lib/**"));
        assert_eq!(glob(".cache/**"), format!("{top}**/.cache/**"));
        assert_eq!(glob(&format!("{top}opt/lib/**")), format!("{top}opt/lib/**"));
    }

    #[test]
    fn code_style_reaches_typescript_and_javascript_sections() {
        let mut settings = Settings::default();
        let ts = LanguageCodeStyle {
            semicolons: Some("remove".into()),
            quotes: Some("single".into()),
            spaces: [("insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces".into(), false)].into(),
            ..Default::default()
        };
        settings.editor.code_style.languages.insert("typescript".into(), ts);
        let js = LanguageCodeStyle { semicolons: Some("insert".into()), ..Default::default() };
        settings.editor.code_style.languages.insert("javascript".into(), js);
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = server("vtsls");
        cfg.settings = Some(json!({ "typescript": { "preferences": { "quoteStyle": "double" } } }));
        configure(&mut cfg, dir.path(), &settings);
        assert_eq!(
            cfg.settings.unwrap(),
            json!({
                "typescript": {
                    "format": { "semicolons": "remove", "insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces": false },
                    // The server's own settings win.
                    "preferences": {
                        "quoteStyle": "double",
                        "quotePreference": "single",
                        "autoImportFileExcludePatterns": [],
                        "autoImportSpecifierExcludeRegexes": [],
                    },
                },
                "javascript": {
                    "format": { "semicolons": "insert" },
                    "preferences": { "autoImportFileExcludePatterns": [], "autoImportSpecifierExcludeRegexes": [] },
                },
            })
        );

        let mut eslint = server("eslint");
        configure(&mut eslint, dir.path(), &settings);
        assert_eq!(eslint.settings, None);
        let mut untouched = server("vtsls");
        configure(&mut untouched, dir.path(), &Settings::default());
        // Nothing set: the server's defaults, and empty exclusion lists so that clearing one reaches
        // a running server.
        let empty = json!({ "autoImportFileExcludePatterns": [], "autoImportSpecifierExcludeRegexes": [] });
        let empty = json!({ "typescript": { "preferences": empty }, "javascript": { "preferences": empty } });
        assert_eq!(untouched.settings, Some(empty));
    }

    #[test]
    fn import_style_reaches_the_preferences_of_each_language() {
        let mut settings = Settings::default();
        let ts = LanguageCodeStyle {
            import_module_specifier: Some("relative".into()),
            import_module_specifier_ending: Some("index".into()),
            auto_import_file_exclude_patterns: vec!["**/index.ts".into()],
            auto_import_specifier_exclude_regexes: vec!["^node:".into()],
            ..Default::default()
        };
        settings.editor.code_style.languages.insert("typescript".into(), ts);
        let js = LanguageCodeStyle {
            import_module_specifier: Some("non-relative".into()),
            // Not a tsserver value: left out.
            import_module_specifier_ending: Some("ts".into()),
            ..Default::default()
        };
        settings.editor.code_style.languages.insert("javascript".into(), js);
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = server("vtsls");
        configure(&mut cfg, dir.path(), &settings);
        assert_eq!(
            cfg.settings.unwrap(),
            json!({
                "typescript": { "preferences": {
                    "importModuleSpecifier": "relative",
                    "importModuleSpecifierPreference": "relative",
                    "importModuleSpecifierEnding": "index",
                    "autoImportFileExcludePatterns": ["**/index.ts"],
                    "autoImportSpecifierExcludeRegexes": ["^node:"],
                } },
                "javascript": { "preferences": {
                    "importModuleSpecifier": "non-relative",
                    "importModuleSpecifierPreference": "non-relative",
                    "autoImportFileExcludePatterns": [],
                    "autoImportSpecifierExcludeRegexes": [],
                } },
            })
        );
    }

    #[test]
    fn variable_type_hints_follow_the_inlay_settings() {
        let hints = |name: &str, types: bool, js_ts_types: bool, own: Option<Value>| {
            let mut settings = Settings::default();
            settings.editor.inlay.types = types;
            settings.editor.inlay.js_ts_types = js_ts_types;
            let mut cfg = server(name);
            cfg.settings = own;
            configure_inlay_hints(&mut cfg, &settings);
            cfg.settings
        };
        let vtsls =
            |on: bool| json!({ "variableTypes": { "enabled": on }, "propertyDeclarationTypes": { "enabled": on } });
        // On by default, as in WebStorm.
        assert!(Settings::default().editor.inlay.js_ts_types);
        assert_eq!(hints("web-ls", true, true, None), hints("vtsls", true, true, None));
        assert_eq!(
            hints("vtsls", true, true, None),
            Some(json!({ "typescript": { "inlayHints": vtsls(true) }, "javascript": { "inlayHints": vtsls(true) } }))
        );
        // Sent when off too, so that a running server turns them off.
        assert_eq!(
            hints("vtsls", true, false, None),
            Some(json!({ "typescript": { "inlayHints": vtsls(false) }, "javascript": { "inlayHints": vtsls(false) } }))
        );
        // Type hints off as a whole: none asked for.
        assert_eq!(hints("vtsls", false, true, None).unwrap()["typescript"]["inlayHints"], vtsls(false));
        let tls = hints("typescript-language-server", true, true, None).unwrap();
        assert_eq!(
            tls["javascript"]["inlayHints"],
            json!({ "includeInlayVariableTypeHints": true, "includeInlayPropertyDeclarationTypeHints": true })
        );
        // The server's own settings win, and keep their other keys.
        let own = json!({ "typescript": { "inlayHints": { "variableTypes": { "enabled": true }, "x": 1 } } });
        let s = hints("vtsls", true, false, Some(own)).unwrap();
        assert_eq!(
            s["typescript"]["inlayHints"],
            json!({ "variableTypes": { "enabled": true }, "propertyDeclarationTypes": { "enabled": false }, "x": 1 })
        );
        assert_eq!(s["javascript"]["inlayHints"], vtsls(false));
        // Other servers (Rust, Kotlin, ESLint…) keep their own defaults.
        assert_eq!(hints("rust-analyzer", true, false, None), None);
        assert_eq!(hints("eslint", true, false, None), None);
    }

    /// web-ls gets the hints vtsls and typescript-language-server have, under what the user set.
    #[test]
    fn web_ls_gets_the_hints_of_the_other_servers() {
        let reg = ide_language::LanguageRegistry::load(None).unwrap();
        let lang = reg.get(&ide_core::LanguageId::new("typescript")).unwrap();
        let bundled = |name: &str| lang.language_servers.iter().find(|s| s.name == name).unwrap().clone();
        let options = |mut cfg: LanguageServerConfig| {
            configure_inlay_hints(&mut cfg, &Settings::default());
            serde_json::to_value(cfg.initialization_options).unwrap()
        };
        let mut hints = options(bundled("web-ls"))["editor"].clone();
        let other = bundled("typescript-language-server").settings.unwrap();
        for (key, value) in other["javascript"]["inlayHints"].as_object().unwrap() {
            assert_eq!(hints.as_object_mut().unwrap().remove(key).as_ref(), Some(value), "{key}");
        }
        assert_eq!(hints, json!({}));
        // What a language definition of the user's turns off stays off.
        let mut own = bundled("web-ls");
        own.initialization_options = Some(toml::toml! { editor = { includeInlayParameterNameHints = "none" } }.into());
        let own = options(own);
        assert_eq!(own["editor"]["includeInlayParameterNameHints"], "none");
        assert_eq!(own["editor"]["includeInlayEnumMemberValueHints"], true);
    }

    /// The bundled language definitions leave the switch's keys to it: a value there would win.
    #[test]
    fn bundled_settings_leave_type_hints_to_the_switch() {
        let reg = ide_language::LanguageRegistry::load(None).unwrap();
        for language in ["typescript", "javascript", "typescriptreact", "javascriptreact", "vue"] {
            let lang = reg.get(&ide_core::LanguageId::new(language)).unwrap();
            let vtsls = lang.language_servers.iter().find(|s| s.name == "vtsls").unwrap();
            let options = serde_json::to_value(&vtsls.initialization_options).unwrap();
            for section in ["typescript", "javascript"] {
                assert_eq!(options[section]["inlayHints"]["enumMemberValues"]["enabled"], true, "{language}");
            }
            if language == "vue" {
                continue;
            }
            let fallback = lang.language_servers.iter().find(|s| s.name == "typescript-language-server").unwrap();
            for enabled in [true, false] {
                let mut settings = Settings::default();
                settings.editor.inlay.js_ts_types = enabled;
                let mut cfg = fallback.clone();
                configure_inlay_hints(&mut cfg, &settings);
                let s = cfg.settings.unwrap();
                for section in ["typescript", "javascript"] {
                    let hints = &s[section]["inlayHints"];
                    assert_eq!(hints["includeInlayVariableTypeHints"], enabled, "{language} / {section}");
                    assert_eq!(hints["includeInlayPropertyDeclarationTypeHints"], enabled, "{language} / {section}");
                    assert_eq!(hints["includeInlayEnumMemberValueHints"], true, "{language} / {section}");
                }
            }
        }
    }

    #[test]
    fn editorconfig_comes_first() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(".editorconfig"),
            "root = true\n[*.ts]\nquote_type = double\nij_typescript_use_semicolon_after_statement = false\n\
             ij_typescript_space_after_comma = false\n[*.js]\nij_javascript_use_double_quotes = false\n",
        )
        .unwrap();
        let mut settings = Settings::default();
        let ts = LanguageCodeStyle {
            semicolons: Some("insert".into()),
            quotes: Some("single".into()),
            ..Default::default()
        };
        settings.editor.code_style.languages.insert("typescript".into(), ts);
        let mut cfg = server("typescript-language-server");
        configure(&mut cfg, dir.path(), &settings);
        let s = cfg.settings.unwrap();
        assert_eq!(
            s["typescript"]["format"],
            json!({ "semicolons": "remove", "insertSpaceAfterCommaDelimiter": false })
        );
        assert_eq!(s["typescript"]["preferences"]["quotePreference"], "double");
        assert_eq!(s["javascript"]["preferences"]["quoteStyle"], "single");

        settings.editor.code_style.editorconfig = false;
        let mut cfg = server("vtsls");
        configure(&mut cfg, dir.path(), &settings);
        let s = cfg.settings.unwrap();
        assert_eq!(s["typescript"]["format"], json!({ "semicolons": "insert" }));
        assert_eq!(s["javascript"].get("format"), None);
    }
}
