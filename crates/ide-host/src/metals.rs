//! Metals (Scala) inlay hints. Metals answers `textDocument/inlayHint` with nothing
//! until the client enables the hint kinds it wants (`inlay-hints.<kind>.enable` in
//! the `metals` settings section, pulled with `workspace/configuration` and pushed
//! with `workspace/didChangeConfiguration`). The IDE's Editor › Inlay Hints switches
//! drive them; Metals reports inferred types, type parameters, pattern-match and
//! X-Ray hints as type hints, and named and by-name parameters and implicit
//! arguments and conversions as parameter hints. Closing labels are their own kind,
//! driven by the closing-labels switch (the `other` switch stays unused, as on the
//! TypeScript path).

use ide_core::settings::Settings;
use ide_language::LanguageServerConfig;
use serde_json::{Value, json};

/// The Metals options each IDE switch turns on with it.
const TYPE_HINTS: [&str; 4] = ["inferred-types", "type-parameters", "hints-in-pattern-match", "hints-x-ray-mode"];
const PARAMETER_HINTS: [&str; 4] =
    ["named-parameters", "by-name-parameters", "implicit-arguments", "implicit-conversions"];

/// Asks Metals for the hint kinds the Editor › Inlay Hints switches allow. Sent when
/// off too, so a running server turns them off on a settings change; the server's
/// own settings win.
pub fn configure_inlay_hints(cfg: &mut LanguageServerConfig, settings: &Settings) {
    if cfg.name != "metals" {
        return;
    }
    let inlay = &settings.editor.inlay;
    let option = |on: bool| json!({ "enable": on });
    let mut hints = serde_json::Map::new();
    for key in TYPE_HINTS {
        hints.insert(key.into(), option(inlay.types));
    }
    for key in PARAMETER_HINTS {
        hints.insert(key.into(), option(inlay.parameters));
    }
    hints.insert("closing-labels".into(), option(inlay.closing_labels));
    let mut merged = json!({ "metals": { "inlay-hints": Value::Object(hints) } });
    if let Some(own) = cfg.settings.take() {
        ide_sdk::apply::merge(&mut merged, own);
    }
    cfg.settings = Some(merged);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(name: &str) -> LanguageServerConfig {
        serde_json::from_value(json!({ "name": name, "command": name })).unwrap()
    }

    fn hints_for(settings: &Settings, own: Option<Value>) -> Value {
        let mut cfg = server("metals");
        cfg.settings = own;
        configure_inlay_hints(&mut cfg, settings);
        cfg.settings.unwrap()["metals"]["inlay-hints"].clone()
    }

    #[test]
    fn metals_hints_follow_the_inlay_settings() {
        // On by default, as for the other languages.
        let all = hints_for(&Settings::default(), None);
        for key in TYPE_HINTS.iter().chain(PARAMETER_HINTS.iter()).copied().chain(["closing-labels"]) {
            assert_eq!(all[key]["enable"], true, "{key}");
        }
        // Type hints off: the type options follow, the rest stay.
        let mut settings = Settings::default();
        settings.editor.inlay.types = false;
        let hints = hints_for(&settings, None);
        for key in TYPE_HINTS {
            assert_eq!(hints[key]["enable"], false, "{key}");
        }
        for key in PARAMETER_HINTS.iter().copied().chain(["closing-labels"]) {
            assert_eq!(hints[key]["enable"], true, "{key}");
        }
        // Parameter name hints off: the parameter options follow.
        let mut settings = Settings::default();
        settings.editor.inlay.parameters = false;
        let hints = hints_for(&settings, None);
        for key in PARAMETER_HINTS {
            assert_eq!(hints[key]["enable"], false, "{key}");
        }
        // Closing labels off.
        let mut settings = Settings::default();
        settings.editor.inlay.closing_labels = false;
        let hints = hints_for(&settings, None);
        assert_eq!(hints["closing-labels"]["enable"], false);
    }

    #[test]
    fn the_server_own_settings_win() {
        let own = json!({ "metals": { "inlay-hints": { "inferred-types": { "enable": false } }, "x": 1 } });
        let s = hints_for(&Settings::default(), Some(own.clone()));
        assert_eq!(s["inferred-types"]["enable"], false);
        assert_eq!(s["closing-labels"]["enable"], true);
        // Keys outside `inlay-hints` survive the merge.
        let mut cfg = server("metals");
        cfg.settings = Some(own);
        configure_inlay_hints(&mut cfg, &Settings::default());
        assert_eq!(cfg.settings.unwrap()["metals"]["x"], 1);
    }

    #[test]
    fn other_servers_are_left_alone() {
        for name in ["vtsls", "typescript-language-server", "rust-analyzer", "jdtls"] {
            let mut cfg = server(name);
            configure_inlay_hints(&mut cfg, &Settings::default());
            assert!(cfg.settings.is_none(), "{name}");
        }
    }
}
