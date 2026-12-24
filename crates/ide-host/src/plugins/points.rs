//! First-party extension points registered by the host, plus
//! [`register_builtin_points`], the one place that lists them. Feature crates
//! own their points (`ide_language::plugin_point`); adding a contribution type
//! means adding a point here or in its crate, and a `defineUiPoint` projection
//! on the client for `Ui` points — nothing else.

use ide_extension::{ExtensionRegistry, Package, UiDecl, UiPoint, UiStore, decode, validate_item_id, validate_when};
use ide_language::plugin_point::{LanguageServersPoint, LanguagesPoint, PluginLanguages};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

pub const COMMANDS: &str = "commands";
const MAX_TITLE: usize = 256;

/// `[[contributes.commands]]`: an action `plugin.<plugin-id>.<id>` in Search
/// Everywhere and the keymap editor; shown before the plugin's code runs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandDecl {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    /// Enablement, evaluated by the client against context keys (`editorLang == rust`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    /// Kept out of Search Everywhere, the Keymap and the toolbar picker (API 1.22): a command
    /// that only gutter actions, links, menus or `prepareCommand` run. Still runnable.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
}

fn command(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let c: CommandDecl = decode(COMMANDS, decl)?;
    validate_item_id(&c.id, "command id")?;
    if let Some(icon) = &c.icon {
        pkg.manifest.needs_api("contributes.commands.icon", 4)?;
        if icon.is_empty() || icon.len() > 256 {
            return Err("command icon: expected 1–256 bytes".into());
        }
    }
    if c.hidden {
        pkg.manifest.needs_api("contributes.commands.hidden", 22)?;
    }
    if c.title.trim().is_empty() {
        return Err(format!("command {:?} has an empty title", c.id));
    }
    if c.title.len() > MAX_TITLE || c.category.as_ref().is_some_and(|x| x.len() > MAX_TITLE) {
        return Err(format!("command {:?}: title or category longer than {MAX_TITLE} bytes", c.id));
    }
    if let Some(when) = &c.when {
        validate_when(when).map_err(|e| format!("command {:?}: {e}", c.id))?;
    }
    let c = CommandDecl { category: c.category.filter(|x| !x.trim().is_empty()), ..c };
    let json = serde_json::to_value(&c).map_err(|e| e.to_string())?;
    let mut out = UiDecl::new(c.id.clone(), c.title, json);
    if let Some(icon) = c.icon.filter(|s| s.ends_with(".svg")) {
        let path = std::path::PathBuf::from(icon);
        let svg = super::icons::read_icon(pkg, &path, super::icons::MAX_SVG)?;
        out.files.push(path);
        out.assets.push((format!("commandIcon/{}", c.id), svg));
    }
    Ok(out)
}

/// Registers every first-party extension point.
#[allow(clippy::too_many_arguments)]
pub fn register_builtin_points(
    registry: &ExtensionRegistry,
    ui: &Arc<UiStore>,
    languages: &Arc<PluginLanguages>,
    run_detectors: &Arc<super::run_detectors::RunDetectors>,
    java_agents: &Arc<super::java_agents::JavaAgents>,
    providers: &Arc<super::providers::Providers>,
    skills: &Arc<super::skills::PluginSkills>,
    devices: &Arc<super::devices::Devices>,
) -> Result<(), String> {
    registry.register(Arc::new(UiPoint::new(COMMANDS, ui.clone(), command)))?;
    registry.register(Arc::new(super::theme::ThemesPoint::new(ui.clone())))?;
    registry.register(Arc::new(LanguagesPoint::new(languages.clone())))?;
    registry.register(Arc::new(LanguageServersPoint::new(languages.clone())))?;
    registry.register(Arc::new(UiPoint::new(super::icons::POINT_ID, ui.clone(), super::icons::icon_theme)))?;
    registry.register(Arc::new(super::run_detectors::RunDetectorsPoint::new(run_detectors.clone())))?;
    registry.register(Arc::new(super::java_agents::JavaAgentsPoint::new(java_agents.clone())))?;
    registry.register(Arc::new(super::skills::SkillsPoint::new(skills.clone())))?;
    registry.register(Arc::new(super::devices::DevicesPoint::new(devices.clone())))?;
    registry.register(Arc::new(super::project_generators::ProjectGeneratorsPoint))?;
    registry.register(Arc::new(super::navigation::IndexersPoint))?;
    registry.register(Arc::new(super::providers::TabTitlesPoint::new(providers.clone())))?;
    registry.register(Arc::new(super::providers::ProvidersPoint::new(providers.clone())))?;
    registry.register(Arc::new(UiPoint::new(super::providers::SECRETS_POINT, ui.clone(), super::providers::secret)))?;
    registry.register(Arc::new(UiPoint::new(
        super::providers::SECRET_GROUPS_POINT,
        ui.clone(),
        super::providers::secret_group,
    )))?;
    registry.register(Arc::new(UiPoint::new(super::search::POINT, ui.clone(), super::search::declaration)))?;
    registry.register(Arc::new(UiPoint::new(super::endpoints::POINT, ui.clone(), super::endpoints::declaration)))?;
    registry.register(Arc::new(UiPoint::new(
        "runConfigurations",
        ui.clone(),
        super::execution::configurations_declaration,
    )))?;
    registry.register(Arc::new(UiPoint::new("snippets", ui.clone(), super::snippets::declaration)))?;
    registry.register(Arc::new(UiPoint::new(super::mcp::POINT, ui.clone(), super::mcp::declaration)))?;
    use super::ui_points as p;
    registry.register(Arc::new(UiPoint::new(p::MENUS, ui.clone(), p::menu)))?;
    registry.register(Arc::new(UiPoint::new(p::DOCUMENT_SESSIONS, ui.clone(), p::document_session)))?;
    registry.register(Arc::new(UiPoint::new(p::TOOLS_SUBMENUS, ui.clone(), p::tools_submenu)))?;
    registry.register(Arc::new(UiPoint::new(p::KEYMAPS, ui.clone(), p::keymap)))?;
    registry.register(Arc::new(UiPoint::new(p::STATUS_BAR, ui.clone(), p::status_item)))?;
    registry.register(Arc::new(UiPoint::new(p::SETTINGS, ui.clone(), p::settings)))?;
    registry.register(Arc::new(UiPoint::new(p::VIEWS, ui.clone(), p::view)))?;
    registry.register(Arc::new(UiPoint::new(p::PROJECT_VIEW_PANES, ui.clone(), p::project_view_pane)))?;
    registry.register(Arc::new(UiPoint::new(p::CUSTOM_EDITORS, ui.clone(), p::custom_editor)))?;
    registry.register(Arc::new(UiPoint::new(p::EDITOR_PANELS, ui.clone(), p::editor_panel)))?;
    registry.register(Arc::new(UiPoint::new(p::OVERLAYS, ui.clone(), p::overlay)))?;
    registry.register(Arc::new(UiPoint::new(p::PROGRESS_BAR, ui.clone(), p::progress_bar)))?;
    registry.register(Arc::new(UiPoint::new(p::CARET_EFFECTS, ui.clone(), p::caret_effect)))?;
    registry.register(Arc::new(UiPoint::new(p::DIALOGS, ui.clone(), p::dialog)))?;
    registry.register(Arc::new(UiPoint::new(p::WEB_TABS, ui.clone(), p::web_tab)))?;
    registry.register(Arc::new(UiPoint::new(p::RUN_CONFIG_TYPES, ui.clone(), p::run_config_type)))?;
    registry.register(Arc::new(UiPoint::new(p::RUN_ANYTHING, ui.clone(), p::run_anything)))?;
    registry.register(Arc::new(UiPoint::new(p::CLONE_SOURCES, ui.clone(), p::clone_source)))?;
    registry.register(Arc::new(UiPoint::new(p::MARKER_ICONS, ui.clone(), p::marker_icon)))?;
    registry.register(Arc::new(UiPoint::new(p::FILE_ICONS, ui.clone(), p::file_icon)))?;
    registry.register(Arc::new(UiPoint::new(p::FILE_TEMPLATES, ui.clone(), p::file_template)))?;
    registry.register(Arc::new(UiPoint::new(p::COMMIT_CHECKS, ui.clone(), p::commit_check)))?;
    registry.register(Arc::new(UiPoint::new(p::SERVER_COMMANDS, ui.clone(), p::server_command)))?;
    registry.register(Arc::new(UiPoint::new(p::MERGE_EDITOR, ui.clone(), p::merge_editor)))?;
    registry.register(Arc::new(UiPoint::new(p::URL_HANDLERS, ui.clone(), p::url_handler)))?;
    registry.register(Arc::new(UiPoint::new(ide_extension::LOCALES_POINT, ui.clone(), p::locales)))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_project_view_panes_as_native_ui_contributions() {
        let registry = ExtensionRegistry::new();
        let ui = Arc::new(UiStore::default());
        register_builtin_points(
            &registry,
            &ui,
            &Arc::default(),
            &Arc::default(),
            &Arc::default(),
            &Arc::default(),
            &Arc::default(),
            &Arc::default(),
        )
        .unwrap();
        let source = r#"
            id = "go-folders"
            name = "Go Folder Groups"
            version = "0.1.0"
            engines.openidea = "^1.21"
            wasm = "plugin.wasm"
            [capabilities]
            required = ["project.read"]
            [[contributes.projectViewPanes]]
            id = "grouped"
            title = "Go Folder Groups"
            weight = 10
            [[contributes.commands]]
            id = "inspect"
            title = "Inspect Node"
            [[contributes.menus]]
            menu = "projectView.context"
            command = "inspect"
            projectViewContext = true
        "#;
        let package =
            |source: &str| Package::new(ide_extension::Manifest::parse(source).unwrap(), std::env::temp_dir());
        registry.commit(registry.prepare(&package(source)).unwrap()).unwrap();
        let panes = ui.items("projectViewPanes", Some("go-folders"));
        assert_eq!(panes.len(), 1);
        assert_eq!(panes[0].key, "grouped");
        assert_eq!(panes[0].decl["weight"], 10);
        assert_eq!(ui.items("menus", Some("go-folders"))[0].decl["projectViewContext"], true);

        for (bad, expected) in [
            (source.replace("^1.21", "^1.20"), "1.21"),
            (source.replace("wasm = \"plugin.wasm\"", ""), "wasm"),
            (source.replace("required = [\"project.read\"]", ""), "project.read"),
            (source.replace("projectView.context", "editor.context"), "projectViewContext"),
            (format!("{source}\n[[contributes.projectViewPanes]]\nid = 'grouped'\ntitle = 'Duplicate'\n"), "duplicate"),
        ] {
            assert!(registry.prepare(&package(&bad)).err().unwrap().contains(expected));
        }
    }

    #[test]
    fn hidden_commands_need_api_1_22_and_keep_their_flag() {
        let registry = ExtensionRegistry::new();
        let ui = Arc::new(UiStore::default());
        register_builtin_points(
            &registry,
            &ui,
            &Arc::default(),
            &Arc::default(),
            &Arc::default(),
            &Arc::default(),
            &Arc::default(),
            &Arc::default(),
        )
        .unwrap();
        let source = r#"
            id = "bazel"
            name = "Bazel"
            version = "0.1.0"
            engines.openidea = "^1.22"
            [[contributes.commands]]
            id = "open-label"
            title = "Bazel: Open Label"
            hidden = true
            [[contributes.commands]]
            id = "sync"
            title = "Bazel: Sync"
        "#;
        let package =
            |source: &str| Package::new(ide_extension::Manifest::parse(source).unwrap(), std::env::temp_dir());
        let older = source.replace("^1.22", "^1.21");
        assert!(registry.prepare(&package(&older)).err().unwrap().contains("1.22"));
        registry.commit(registry.prepare(&package(source)).unwrap()).unwrap();
        let commands = ui.items(COMMANDS, Some("bazel"));
        let hidden = |id: &str| commands.iter().find(|c| c.key == id).unwrap().decl.get("hidden").cloned();
        assert_eq!(hidden("open-label"), Some(serde_json::Value::Bool(true)));
        assert_eq!(hidden("sync"), None);
    }
}
