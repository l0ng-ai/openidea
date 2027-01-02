//! Declarative UI contributions: menus, key
//! bindings, status bar items and settings (L0, shown before any code runs),
//! and the views and custom editors whose content plugin code renders (L2).
//! Everything is validated here; the client only projects the JSON.
//!
//! ```toml
//! [[contributes.menus]]
//! menu = "editor.context"          # projectView.context, editorTab.context, tools, viewItem.context, commit.message,
//!                                  # services.context / services.toolbar (API 1.18: the Services tree's own nodes),
//!                                  # openIn (API 1.19: the Open In › submenu of the editor, its tab and the project view),
//!                                  # customEditor.toolbar (API 1.21: strip above a split/preview custom editor's text half)
//! command = "check"
//! when = "editorLang == java"
//! # view = "<view id>"             # required for (only allowed on) viewItem.context and customEditor.toolbar
//!
//! [[contributes.keymaps]]
//! command = "check"
//! key = "Ctrl+Alt+C"               # `mac` for a different binding on macOS (`Meta+Alt+C`)
//! # key = "Escape" + when = "…"     # API 1.10: Escape in an editor that the IDE had no use for
//!
//! [[contributes.statusBar]]
//! id = "branch"
//! icon = "icons/branch.svg"        # API 1.21: built-in name or package SVG (`iconDark` for dark themes); optional if `text` is given
//! text = "…"                       # optional when `icon` is given (API 1.21); code replaces it with `set-status-item("branch", …)`
//! command = "show"
//! when = "workspaceContains:pom.xml" # API 1.26: optional; while false the item is hidden
//!
//! [contributes.settings]
//! schema = "settings.schema.json"  # {"properties": {"key": {"type": "boolean", "default": true, …}}}
//! # group = "languages"            # API 1.26: "plugins" (default), "languages" (Languages & Frameworks), or "tools" (Tools)
//!
//! [[contributes.settings.actions]] # API 1.28
//! title = "Check"
//! command = "check"
//! key = "key"                      # optional: place the button beside this field
//!
//! [[contributes.views]]
//! id = "jobs"
//! title = "Jobs"
//! icon = "server"
//! location = "right"               # left, right, bottom, services (nodes of the Services tool window)
//!
//! [[contributes.customEditors]]
//! id = "table"
//! title = "Table"
//! patterns = ["*.csv", "*.tsv"]
//! priority = "default"             # or "option": only through Open With
//! layout = "tab"                   # or "split" / "preview" beside editor, or "tabs" (API 1.24: bottom Text / editor tabs)
//! web = "web/index.html"           # a web page from the package instead of rendered content
//! frames = ["https://example.com"] # API 1.16: origins the page may embed; each needs `net:<host>`
//!
//! [[contributes.editorPanels]]
//! id = "minimap"
//! web = "web/index.html"           # beside each editor group's text editor; needs `editor.read`
//! width = 110                      # pixels, 40–400
//! when = "plugin.<id>.enabled"     # optional
//!
//! [[contributes.overlays]]
//! id = "stage"
//! web = "web/stage.html"           # floats over the workbench, never takes the focus (API 1.18)
//! width = 320                      # pixels, 40–800; the page can resize it within those bounds
//! height = 240
//! anchor = "bottom-right"          # top-left … bottom-right (nine); the page can move it
//! when = "plugin.<id>.showing"     # optional
//! interactive = true               # optional; false lets every click through to the IDE
//!
//! [[contributes.dialogs]]
//! id = "preview"
//! title = "SQL Preview"            # the dialog's title bar
//! web = "web/preview.html"         # modal, resizable; opened by `views.reveal("preview")` (API 1.18)
//! width = 900                      # pixels, 320–1600
//! height = 600                     # pixels, 200–1200
//!
//! [[contributes.runConfigTypes]]
//! id = "tomcat"
//! label = "SmartTomcat"            # shown in Add New Configuration and Edit Configurations
//! web = "web/run-config.html"      # custom Run/Debug Configurations form (API 1.20)
//!
//! [[contributes.fileIcons]]
//! id = "drawing"
//! patterns = ["*.excalidraw"]
//! icon = "icons/drawing.svg"
//! iconDark = "icons/drawing_dark.svg"
//!
//! [[contributes.commitChecks]]
//! id = "conventional"
//! title = "Conventional Commits"   # Commit Options › Before Commit; `commit-checker.check` runs it
//!
//! [[contributes.serverCommands]]
//! server = "phoxite"               # the language server whose results carry the command
//! command = "laravel.modelView"    # a command the server leaves to the client
//! run = "model-view"               # this plugin's command; needs `lsp:phoxite`
//!
//! [[contributes.mergeEditor]]
//! command = "open-merge-editor"    # API 1.26: runs with the conflicted file once the user picks
//!                                  # this plugin in Settings › Version Control › Confirmation
//! when = "resourceExtname != .lock" # optional; false opens the built-in merge editor
//!
//! [[contributes.fileTemplates]]
//! id = "drawing"
//! name = "Excalidraw Drawing"
//! extension = "excalidraw"
//! path = "templates/drawing.excalidraw"
//! ```

use ide_extension::{
    Capability, LOCALES_DIR, Package, UiDecl, decode, valid_url_handler_host, validate_item_id, validate_when,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

/// A view whose tree shows in the Services tool window; the plugin's
/// `detail-provider` renders the selected node's pane.
pub const SERVICES_LOCATION: &str = "services";
pub const MENUS: &str = "menus";
pub const DOCUMENT_SESSIONS: &str = "documentSessions";
pub const TOOLS_SUBMENUS: &str = "toolsSubmenus";
pub const KEYMAPS: &str = "keymaps";
pub const STATUS_BAR: &str = "statusBar";
pub const SETTINGS: &str = "settings";
pub const VIEWS: &str = "views";
pub const PROJECT_VIEW_PANES: &str = "projectViewPanes";
pub const CUSTOM_EDITORS: &str = "customEditors";
pub const EDITOR_PANELS: &str = "editorPanels";
pub const OVERLAYS: &str = "overlays";
/// A web page that skins background task progress indicators (API 1.23; `task-list` and `modal-dialog` in API 1.28).
pub const PROGRESS_BAR: &str = "progressBar";
pub const CARET_EFFECTS: &str = "caretEffects";
pub const DIALOGS: &str = "dialogs";
pub const WEB_TABS: &str = "webTabs";
pub const RUN_CONFIG_TYPES: &str = "runConfigTypes";
pub const RUN_ANYTHING: &str = "runAnything";
/// Entries of the Clone Repository dialog's source list, each a web page.
pub const CLONE_SOURCES: &str = "cloneSources";
/// The points whose declarations can name a `web` page (served, messaged, sent view events).
pub const WEB_POINTS: [&str; 10] = [
    VIEWS,
    CUSTOM_EDITORS,
    EDITOR_PANELS,
    OVERLAYS,
    DIALOGS,
    WEB_TABS,
    RUN_CONFIG_TYPES,
    CLONE_SOURCES,
    PROGRESS_BAR,
    CARET_EFFECTS,
];
pub const FILE_ICONS: &str = "fileIcons";
pub const MARKER_ICONS: &str = "markerIcons";
pub const FILE_TEMPLATES: &str = "fileTemplates";
pub const COMMIT_CHECKS: &str = "commitChecks";
pub const SERVER_COMMANDS: &str = "serverCommands";
/// A merge editor the user can choose instead of the built-in one (API 1.26).
pub const MERGE_EDITOR: &str = "mergeEditor";
/// URL handlers letting an enabled plugin open matching `http:`/`https:` links inside the IDE (API 1.26).
pub const URL_HANDLERS: &str = "urlHandlers";

const VIEW_ITEM_MENU: &str = "viewItem.context";
/// The toolbar above the commit message (Commit tool window and dialog).
const COMMIT_MESSAGE_MENU: &str = "commit.message";
/// The Services tool window's context menu and toolbar for the IDE's own nodes (run
/// configurations, Docker containers…): the command gets the selected services.
const SERVICES_MENUS: [&str; 2] = ["services.context", "services.toolbar"];
/// The Open In › submenu of the editor, editor tab and project view menus: the command gets the file.
const OPEN_IN_MENU: &str = "openIn";
/// Context menu of tables/views in the Database tool window (API 1.20).
const DATABASE_TABLE_MENU: &str = "database.table.context";
/// Context menus of data sources, schemas/databases, and columns in the Database tool window (API 1.21).
const DATABASE_SOURCE_MENU: &str = "database.source.context";
const DATABASE_SCHEMA_MENU: &str = "database.schema.context";
const DATABASE_COLUMN_MENU: &str = "database.column.context";
/// Toolbar of the Database tool window: the command gets the selected nodes (API 1.28).
const DATABASE_TOOLBAR_MENU: &str = "database.toolbar";
/// Toolbar of the Run and Debug consoles (API 1.21).
const RUN_CONSOLE_TOOLBAR_MENU: &str = "runConsole.toolbar";
/// Toolbar above the text editor of a split/preview custom editor (API 1.21).
const CUSTOM_EDITOR_TOOLBAR_MENU: &str = "customEditor.toolbar";
pub(super) const GIT_BRANCHES_POPUP_MENU: &str = "git.branches.popup";
pub(super) const GIT_BRANCH_CONTEXT_MENU: &str = "git.branch.context";
pub(super) const GIT_LOG_CONTEXT_MENU: &str = "git.log.context";
/// Context menu of changed files in the Commit tool window, Commit dialog and Local Changes (API 1.26).
const CHANGES_CONTEXT_MENU: &str = "changes.context";
/// Context menu of the changed files list in Git Log and File History (API 1.26).
const GIT_LOG_CHANGES_CONTEXT_MENU: &str = "git.log.changes.context";
const RENDERED_DOC_MENU: &str = "renderedDoc.context";
/// The Maven and Gradle tool windows' context menus and toolbars: the command gets the selected
/// nodes and their projects (API 1.26).
const BUILD_TOOL_MENUS: [&str; 4] = ["maven.context", "maven.toolbar", "gradle.context", "gradle.toolbar"];
/// Action buttons on fenced code blocks rendered in Markdown Live Preview and Preview Only (API 1.28).
const MARKDOWN_CODE_BLOCK_MENU: &str = "markdown.codeBlock";
const MENU_IDS: [&str; 31] = [
    "editor.context",
    "projectView.context",
    "editorTab.context",
    "tools",
    VIEW_ITEM_MENU,
    COMMIT_MESSAGE_MENU,
    "editor.title",
    "mainToolbar",
    "problems.context",
    "searchResults.context",
    SERVICES_MENUS[0],
    SERVICES_MENUS[1],
    OPEN_IN_MENU,
    DATABASE_TABLE_MENU,
    DATABASE_SOURCE_MENU,
    DATABASE_SCHEMA_MENU,
    DATABASE_COLUMN_MENU,
    DATABASE_TOOLBAR_MENU,
    RUN_CONSOLE_TOOLBAR_MENU,
    CUSTOM_EDITOR_TOOLBAR_MENU,
    GIT_BRANCHES_POPUP_MENU,
    GIT_BRANCH_CONTEXT_MENU,
    GIT_LOG_CONTEXT_MENU,
    CHANGES_CONTEXT_MENU,
    GIT_LOG_CHANGES_CONTEXT_MENU,
    RENDERED_DOC_MENU,
    BUILD_TOOL_MENUS[0],
    BUILD_TOOL_MENUS[1],
    BUILD_TOOL_MENUS[2],
    BUILD_TOOL_MENUS[3],
    MARKDOWN_CODE_BLOCK_MENU,
];
const MAX_TITLE: usize = 256;
const MAX_SETTINGS: usize = 200;
const MAX_PATTERNS: usize = 16;

/// Command ids the package declares.
fn commands(pkg: &Package) -> BTreeSet<String> {
    pkg.manifest
        .declarations(super::COMMANDS)
        .iter()
        .filter_map(|d| d.get("id").and_then(|v| v.as_str()).map(str::to_owned))
        .collect()
}

fn declared_view(pkg: &Package, id: &str) -> Option<toml::Value> {
    pkg.manifest.declarations(VIEWS).into_iter().find(|d| d.get("id").and_then(|v| v.as_str()) == Some(id))
}

fn declared_custom_editor(pkg: &Package, id: &str) -> Option<toml::Value> {
    pkg.manifest.declarations(CUSTOM_EDITORS).into_iter().find(|d| d.get("id").and_then(|v| v.as_str()) == Some(id))
}

fn declared_command(pkg: &Package, point: &str, command: &str) -> Result<(), String> {
    if commands(pkg).contains(command) {
        Ok(())
    } else {
        Err(format!("contributes.{point}: command {command:?} is not declared under [[contributes.commands]]"))
    }
}

fn title(point: &str, t: &str) -> Result<(), String> {
    if t.trim().is_empty() || t.len() > MAX_TITLE {
        return Err(format!("contributes.{point}: titles are 1–{MAX_TITLE} bytes"));
    }
    Ok(())
}

fn json<T: Serialize>(v: &T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ProjectViewPaneDecl {
    id: String,
    title: String,
    #[serde(default)]
    weight: i32,
}

pub(super) fn project_view_pane(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let pane: ProjectViewPaneDecl = decode(PROJECT_VIEW_PANES, decl)?;
    pkg.manifest.needs_api("contributes.projectViewPanes", 21)?;
    validate_item_id(&pane.id, "project view pane id")?;
    if pane.id == "project" {
        return Err("contributes.projectViewPanes: `project` is the built-in pane id".into());
    }
    if pkg
        .manifest
        .declarations(PROJECT_VIEW_PANES)
        .iter()
        .filter(|value| value.get("id").and_then(toml::Value::as_str) == Some(&pane.id))
        .nth(1)
        .is_some()
    {
        return Err(format!("contributes.projectViewPanes: duplicate pane id {:?}", pane.id));
    }
    title(PROJECT_VIEW_PANES, &pane.title)?;
    if pkg.manifest.wasm.is_none() || !pkg.manifest.declares(&ide_extension::Capability::ProjectRead) {
        return Err("contributes.projectViewPanes needs `wasm` and the `project.read` capability".into());
    }
    Ok(UiDecl::new(pane.id.clone(), pane.title.clone(), json(&pane)?))
}

/// The parent remains a regular Tools command on clients without submenu support.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ToolsSubmenu {
    command: String,
    commands: Vec<String>,
}

pub(super) fn tools_submenu(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: ToolsSubmenu = decode(TOOLS_SUBMENUS, decl)?;
    let ids = commands(pkg);
    if !ids.contains(&d.command)
        || !pkg.manifest.declarations(MENUS).iter().any(|m| {
            m.get("menu").and_then(|v| v.as_str()) == Some("tools")
                && m.get("command").and_then(|v| v.as_str()) == Some(d.command.as_str())
        })
    {
        return Err("contributes.toolsSubmenus: parent must be a declared Tools command".into());
    }
    let mut seen = BTreeSet::from([&d.command]);
    if d.commands.is_empty() || d.commands.iter().any(|id| !ids.contains(id) || !seen.insert(id)) {
        return Err("contributes.toolsSubmenus: expected distinct declared commands other than the parent".into());
    }
    Ok(UiDecl::new(d.command.clone(), d.command.clone(), json(&d)?))
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct MenuDecl {
    menu: String,
    command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    view: Option<String>,
    /// Groups the plugin's entries of one context menu that name the same
    /// submenu under it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    submenu: Option<String>,
    #[serde(rename = "projectViewContext", default, skip_serializing_if = "Option::is_none")]
    project_view_context: Option<bool>,
    /// For `markdown.codeBlock` (API 1.28): double-clicking the rendered block runs this
    /// command while `when` holds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    primary: Option<bool>,
}

pub(super) fn menu(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: MenuDecl = decode(MENUS, decl)?;
    if !MENU_IDS.contains(&d.menu.as_str()) {
        return Err(format!("contributes.menus: unknown menu {:?} (one of {})", d.menu, MENU_IDS.join(", ")));
    }
    if d.project_view_context.is_some() {
        if d.menu != "projectView.context" {
            return Err("contributes.menus: projectViewContext only applies to projectView.context".into());
        }
        pkg.manifest.needs_api("contributes.menus.projectViewContext", 21)?;
    }
    if d.primary.is_some() && d.menu != MARKDOWN_CODE_BLOCK_MENU {
        return Err("contributes.menus: `primary` only applies to markdown.codeBlock".into());
    }
    declared_command(pkg, MENUS, &d.command)?;
    if d.menu == RENDERED_DOC_MENU {
        pkg.manifest.needs_api("contributes.menus: renderedDoc.context", 25)?;
    }
    if ["editor.title", "mainToolbar", "problems.context", "searchResults.context"].contains(&d.menu.as_str()) {
        pkg.manifest.needs_api("contributes.menus: language workbench menus", 4)?;
    }
    if d.menu == COMMIT_MESSAGE_MENU {
        pkg.manifest.needs_api(&format!("contributes.menus: {COMMIT_MESSAGE_MENU}"), 3)?;
    }
    if SERVICES_MENUS.contains(&d.menu.as_str()) {
        pkg.manifest.needs_api(&format!("contributes.menus: {}", d.menu), 18)?;
    }
    if d.menu == DATABASE_TABLE_MENU {
        pkg.manifest.needs_api(&format!("contributes.menus: {DATABASE_TABLE_MENU}"), 20)?;
    }
    if [GIT_BRANCHES_POPUP_MENU, GIT_BRANCH_CONTEXT_MENU].contains(&d.menu.as_str()) {
        pkg.manifest.needs_api(&format!("contributes.menus: {}", d.menu), 21)?;
        if d.submenu.is_some() {
            return Err(format!("contributes.menus: `submenu` is not supported by {:?}", d.menu));
        }
    }
    if d.menu == GIT_LOG_CONTEXT_MENU {
        pkg.manifest.needs_api(&format!("contributes.menus: {GIT_LOG_CONTEXT_MENU}"), 26)?;
    }
    if [CHANGES_CONTEXT_MENU, GIT_LOG_CHANGES_CONTEXT_MENU].contains(&d.menu.as_str())
        || BUILD_TOOL_MENUS.contains(&d.menu.as_str())
    {
        pkg.manifest.needs_api(&format!("contributes.menus: {}", d.menu), 26)?;
    }
    if [DATABASE_SOURCE_MENU, DATABASE_SCHEMA_MENU, DATABASE_COLUMN_MENU].contains(&d.menu.as_str()) {
        pkg.manifest.needs_api(&format!("contributes.menus: {}", d.menu), 21)?;
    }
    if d.menu == OPEN_IN_MENU {
        pkg.manifest.needs_api(&format!("contributes.menus: {OPEN_IN_MENU}"), 19)?;
    }
    if d.menu == RUN_CONSOLE_TOOLBAR_MENU {
        pkg.manifest.needs_api(&format!("contributes.menus: {RUN_CONSOLE_TOOLBAR_MENU}"), 21)?;
    }
    if d.menu == CUSTOM_EDITOR_TOOLBAR_MENU {
        pkg.manifest.needs_api(&format!("contributes.menus: {CUSTOM_EDITOR_TOOLBAR_MENU}"), 21)?;
    }
    if d.menu == DATABASE_TOOLBAR_MENU {
        pkg.manifest.needs_api(&format!("contributes.menus: {DATABASE_TOOLBAR_MENU}"), 28)?;
    }
    if d.menu == MARKDOWN_CODE_BLOCK_MENU {
        pkg.manifest.needs_api(&format!("contributes.menus: {MARKDOWN_CODE_BLOCK_MENU}"), 28)?;
        if !pkg.manifest.capabilities.all().any(|c| *c == ide_extension::Capability::EditorRead) {
            return Err(format!(
                "contributes.menus: {MARKDOWN_CODE_BLOCK_MENU} needs the `editor.read` capability (the command gets the block's text)"
            ));
        }
    }
    if let Some(w) = &d.when {
        validate_when(w).map_err(|e| format!("contributes.menus: {e}"))?;
    }
    if let Some(submenu) = &d.submenu {
        if !d.menu.ends_with(".context") {
            return Err(format!("contributes.menus: `submenu` is only for context menus, not {:?}", d.menu));
        }
        title(MENUS, submenu)?;
        pkg.manifest.needs_api("contributes.menus: submenu", 3)?;
    }
    let key = match (d.menu.as_str(), &d.view) {
        (VIEW_ITEM_MENU, None) => return Err(format!("contributes.menus: {VIEW_ITEM_MENU} needs `view`")),
        (VIEW_ITEM_MENU, Some(v)) => {
            pkg.manifest.needs_api(&format!("contributes.menus: {VIEW_ITEM_MENU}"), 2)?;
            let Some(view) = declared_view(pkg, v) else {
                return Err(format!("contributes.menus: view {v:?} is not declared under [[contributes.views]]"));
            };
            if view.get("web").is_some() {
                return Err(format!(
                    "contributes.menus: view {v:?} is a web view (viewItem.context needs a tree or list the plugin renders)"
                ));
            }
            format!("{VIEW_ITEM_MENU}/{v}/{}", d.command)
        }
        (CUSTOM_EDITOR_TOOLBAR_MENU, None) => {
            return Err(format!("contributes.menus: {CUSTOM_EDITOR_TOOLBAR_MENU} needs `view`"));
        }
        (CUSTOM_EDITOR_TOOLBAR_MENU, Some(v)) => {
            let Some(editor) = declared_custom_editor(pkg, v) else {
                return Err(format!(
                    "contributes.menus: view {v:?} is not declared under [[contributes.customEditors]]"
                ));
            };
            let layout = editor.get("layout").and_then(|l| l.as_str()).unwrap_or("tab");
            if !matches!(layout, "split" | "preview" | "tabs") {
                return Err(format!(
                    "contributes.menus: custom editor {v:?} has `layout = {layout:?}` ({CUSTOM_EDITOR_TOOLBAR_MENU} requires `layout = \"split\"`, \"preview\" or \"tabs\")"
                ));
            }
            format!("{CUSTOM_EDITOR_TOOLBAR_MENU}/{v}/{}", d.command)
        }
        (_, Some(_)) => {
            return Err(format!(
                "contributes.menus: `view` is only for {VIEW_ITEM_MENU} and {CUSTOM_EDITOR_TOOLBAR_MENU}"
            ));
        }
        (_, None) => format!("{}/{}", d.menu, d.command),
    };
    Ok(UiDecl::new(key, d.command.clone(), json(&d)?))
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct KeymapDecl {
    command: String,
    key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mac: Option<String>,
    /// Only with an `Escape` binding (API 1.10): when the command clears something.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
}

/// The one plain key a plugin may bind (API 1.10): in a focused editor, after the IDE's own uses of
/// Escape (popups, completion, rename, selection, extra carets, Vim) found nothing to do, like a
/// handler at the end of IDEA's EditorEscape chain.
const ESCAPE: &str = "Escape";

const MODIFIERS: [&str; 4] = ["Meta", "Ctrl", "Alt", "Shift"];
const NAMED_KEYS: [&str; 24] = [
    "Enter",
    "Escape",
    "Tab",
    "Space",
    "Backspace",
    "Delete",
    "Insert",
    "Home",
    "End",
    "PageUp",
    "PageDown",
    "Up",
    "Down",
    "Left",
    "Right",
    "Minus",
    "Equal",
    "Comma",
    "Period",
    "Slash",
    "Semicolon",
    "Quote",
    "Backslash",
    "Backquote",
];

/// `Ctrl+Alt+C`, `Meta+K Meta+C` (a chord): at least one modifier per
/// stroke but for function keys, so plugins can't take plain typing.
pub fn validate_binding(binding: &str) -> Result<(), String> {
    let strokes: Vec<&str> = binding.split(' ').collect();
    if strokes.is_empty() || strokes.len() > 2 {
        return Err(format!("{binding:?}: one stroke, or two for a chord"));
    }
    for stroke in strokes {
        let parts: Vec<&str> = stroke.split('+').collect();
        let (key, mods) = parts.split_last().ok_or_else(|| format!("{binding:?}: empty stroke"))?;
        let mut seen = BTreeSet::new();
        for m in mods {
            if !MODIFIERS.contains(m) || !seen.insert(*m) {
                return Err(format!("{binding:?}: unknown or repeated modifier {m:?}"));
            }
        }
        let function = key.strip_prefix('F').and_then(|n| n.parse::<u8>().ok()).is_some_and(|n| (1..=24).contains(&n));
        let plain = key.len() == 1 && key.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
        if !(function || plain || NAMED_KEYS.contains(key)) {
            return Err(format!("{binding:?}: unknown key {key:?}"));
        }
        if !function && seen.iter().all(|m| *m == "Shift") {
            return Err(format!("{binding:?}: needs Ctrl, Alt or Meta (plain keys are for typing)"));
        }
    }
    Ok(())
}

pub(super) fn keymap(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: KeymapDecl = decode(KEYMAPS, decl)?;
    declared_command(pkg, KEYMAPS, &d.command)?;
    let escape = d.key == ESCAPE || d.mac.as_deref() == Some(ESCAPE);
    if escape {
        if d.key != ESCAPE || d.mac.as_deref().is_some_and(|m| m != ESCAPE) {
            return Err("contributes.keymaps: an Escape binding is Escape on every platform".into());
        }
        pkg.manifest.needs_api("contributes.keymaps key = \"Escape\"", 10)?;
        let when = d.when.as_deref().ok_or("contributes.keymaps: an Escape binding needs a `when` clause")?;
        validate_when(when).map_err(|e| format!("contributes.keymaps: {e}"))?;
    } else if d.when.is_some() {
        return Err("contributes.keymaps: `when` is only for an Escape binding".into());
    }
    for binding in std::iter::once(&d.key).chain(&d.mac) {
        if binding != ESCAPE {
            validate_binding(binding).map_err(|e| format!("contributes.keymaps: {e}"))?;
        }
        let key_names = binding.split_whitespace().filter_map(|stroke| stroke.rsplit('+').next());
        if key_names.into_iter().any(|key| key == "Backslash" || key == "Backquote") {
            pkg.manifest.needs_api("contributes.keymaps key `Backslash` / `Backquote`", 21)?;
        }
    }
    Ok(UiDecl::new(d.command.clone(), d.key.clone(), json(&d)?))
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusDecl {
    id: String,
    #[serde(default)]
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon_dark: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tooltip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    #[serde(default = "right")]
    align: String,
    #[serde(default)]
    priority: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
}

fn right() -> String {
    "right".into()
}

/// Asset id of a status bar item's SVG (`dark`: its dark-theme variant).
pub fn status_bar_icon_asset(id: &str, dark: bool) -> String {
    format!("statusBarIcon/{id}/{}", if dark { "dark" } else { "light" })
}

pub(super) fn status_item(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: StatusDecl = decode(STATUS_BAR, decl)?;
    validate_item_id(&d.id, "status bar item id")?;
    if d.icon.is_some() || d.icon_dark.is_some() || d.text.is_empty() {
        pkg.manifest.needs_api(&format!("status bar item {:?}: `icon` / empty `text`", d.id), 21)?;
    }
    if d.text.len() > 128 || d.tooltip.as_ref().is_some_and(|t| t.len() > 1024) {
        return Err(format!("status bar item {:?}: `text` up to 128 bytes, `tooltip` up to 1 KiB", d.id));
    }
    if d.text.is_empty() && d.icon.is_none() {
        return Err(format!("status bar item {:?}: `text` (1–128 bytes) or `icon` is required", d.id));
    }
    if d.align != "left" && d.align != "right" {
        return Err(format!("status bar item {:?}: `align` is left or right", d.id));
    }
    if d.priority > 1000 {
        return Err(format!("status bar item {:?}: `priority` is 0–1000", d.id));
    }
    if let Some(c) = &d.command {
        declared_command(pkg, STATUS_BAR, c)?;
    }
    if let Some(when) = &d.when {
        pkg.manifest.needs_api("contributes.statusBar.when", 26)?;
        validate_when(when).map_err(|e| format!("contributes.statusBar: {e}"))?;
    }
    let mut files = Vec::new();
    let mut assets = Vec::new();
    if let Some(icon) = &d.icon {
        if icon.ends_with(".svg") {
            let path = PathBuf::from(icon);
            let svg = super::icons::read_icon(pkg, &path, super::icons::MAX_SVG)?;
            files.push(path);
            assets.push((status_bar_icon_asset(&d.id, false), svg));
        } else if icon.trim().is_empty() || icon.len() > 128 || icon.chars().any(char::is_control) {
            return Err(format!("status bar item {:?}: `icon` is 1–128 bytes without controls", d.id));
        }
    }
    if let Some(dark) = &d.icon_dark {
        if !d.icon.as_deref().is_some_and(|i| i.ends_with(".svg")) || !dark.ends_with(".svg") {
            return Err(format!("status bar item {:?}: `iconDark` requires an .svg `icon` and an .svg path", d.id));
        }
        let path = PathBuf::from(dark);
        let svg = super::icons::read_icon(pkg, &path, super::icons::MAX_SVG)?;
        files.push(path);
        assets.push((status_bar_icon_asset(&d.id, true), svg));
    }
    let label = if d.text.is_empty() { d.tooltip.clone().unwrap_or_else(|| d.id.clone()) } else { d.text.clone() };
    let mut out = UiDecl::new(d.id.clone(), label, json(&d)?);
    out.files = files;
    out.assets = assets;
    Ok(out)
}

/// The plugin API minor that adds `[contributes.settings].group`.
const SETTINGS_GROUP_API: u64 = 26;
const SETTINGS_ACTIONS_API: u64 = 28;
const SETTINGS_GROUPS: [&str; 3] = ["plugins", "languages", "tools"];

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SettingsDecl {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    group: Option<String>,
    schema: Option<PathBuf>,
    actions: Option<Vec<SettingsAction>>,
    #[serde(default)]
    pages: Vec<SettingsPage>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SettingsPage {
    id: String,
    title: String,
    schema: PathBuf,
    #[serde(default)]
    actions: Vec<SettingsAction>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SettingsAction {
    title: String,
    command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    key: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SchemaFile {
    #[serde(deserialize_with = "ordered_properties")]
    properties: Vec<(String, Box<serde_json::value::RawValue>)>,
}

// Preserve schema field order locally, without changing serde_json maps throughout the host.
fn ordered_properties<'de, D>(deserializer: D) -> Result<Vec<(String, Box<serde_json::value::RawValue>)>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct Properties;
    impl<'de> serde::de::Visitor<'de> for Properties {
        type Value = Vec<(String, Box<serde_json::value::RawValue>)>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("an object of setting schemas")
        }

        fn visit_map<M: serde::de::MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
            let mut fields = Vec::new();
            let mut keys = BTreeSet::new();
            while let Some((key, value)) = map.next_entry::<String, Box<serde_json::value::RawValue>>()? {
                if !keys.insert(key.clone()) {
                    return Err(serde::de::Error::custom(format!("duplicate setting key {key:?}")));
                }
                fields.push((key, value));
            }
            Ok(fields)
        }
    }
    deserializer.deserialize_map(Properties)
}

/// A sample shown in a setting's own style (the Colour Scheme colours), e.g. the
/// message an Inspection Lens severity produces.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct SettingExample {
    pub text: String,
    /// `error`, `warning`, `weak`, `typo`, `info` or `muted`: which sample style to draw.
    pub style: String,
}

/// One setting of a plugin.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingSchema {
    pub key: String,
    /// A scalar, top-level `array`, or `object` table row.
    #[serde(rename = "type")]
    pub kind: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub default: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(default)]
    pub multiline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example: Option<SettingExample>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<Box<SettingSchema>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub properties: Vec<SettingSchema>,
    /// API 1.21: how the value is edited (`radio`, `segmented`, `slider`, `color`, `checkbox-list`;
    /// `select` is the default for an `enum`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presentation: Option<String>,
    /// API 1.21: a label, hint and icon for each `enum` value, in `enum` order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub enum_options: Vec<SettingOption>,
    /// API 1.21: bounds of a number or integer setting (`step`: the slider's increment).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maximum: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<f64>,
    /// API 1.21: shown only while another setting of the page has one of some values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<SettingWhen>,
    /// API 1.28: `"uri"` marks a string column as a `net:setting:` host source.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
}

/// The plugin API minor that adds `presentation`, `enumOptions`, `when` and number bounds.
const SETTING_CONTROLS_API: u64 = 21;
/// The plugin API minor that adds `format`, and array settings as the source of a `net:setting:` grant.
pub(super) const SETTING_FORMAT_API: u64 = 28;
const RADIO: &str = "radio";
const SEGMENTED: &str = "segmented";
const SLIDER: &str = "slider";
const COLOR: &str = "color";
const CHECKBOX_LIST: &str = "checkbox-list";
const PRESENTATIONS: [&str; 6] = ["select", RADIO, SEGMENTED, SLIDER, COLOR, CHECKBOX_LIST];
/// Option icons across a plugin's settings, each a light and maybe a dark SVG.
const MAX_SETTING_ICONS: usize = 256;

/// One value of an `enum` setting as the page shows it (API 1.21).
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingOption {
    pub value: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// A package SVG beside the label; `iconDark` is its dark-theme variant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_dark: Option<PathBuf>,
}

/// `{"key": "mode", "equals": "custom"}` or `{"key": "mode", "in": ["a", "b"]}` (API 1.20).
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SettingWhen {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub equals: Option<Value>,
    #[serde(default, rename = "in", skip_serializing_if = "Option::is_none")]
    pub one_of: Option<Vec<Value>>,
}

impl SettingWhen {
    fn values(&self) -> impl Iterator<Item = &Value> {
        self.equals.iter().chain(self.one_of.iter().flatten())
    }
}

/// Asset id of the SVG of option `index` of a setting's `enumOptions` (`dark`: its dark variant).
pub fn setting_icon_asset(key: &str, index: usize, dark: bool) -> String {
    format!("settingIcon/{key}/{index}/{}", if dark { "dark" } else { "light" })
}

fn is_hex_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

impl SettingSchema {
    /// Whether `v` is a valid value of this setting.
    pub fn accepts(&self, v: &Value) -> bool {
        let presented = |p: &str| self.presentation.as_deref() == Some(p);
        match self.kind.as_str() {
            "boolean" => v.is_boolean(),
            "integer" | "number" => {
                let whole = v.is_i64() || v.is_u64();
                (whole || (self.kind == "number" && v.is_number()))
                    && v.as_f64().is_some_and(|n| {
                        self.minimum.is_none_or(|min| n >= min) && self.maximum.is_none_or(|max| n <= max)
                    })
            }
            "array" => v.as_array().is_some_and(|a| {
                a.len() <= 1000
                    && self.items.as_ref().is_some_and(|item| a.iter().all(|v| item.accepts(v)))
                    && (!presented(CHECKBOX_LIST)
                        || a.iter().filter_map(Value::as_str).collect::<BTreeSet<_>>().len() == a.len())
            }),
            "object" => v.as_object().is_some_and(|o| {
                o.len() == self.properties.len()
                    && self.properties.iter().all(|p| o.get(&p.key).is_some_and(|v| p.accepts(v)))
            }),
            _ => v.as_str().is_some_and(|s| {
                s.len() <= 64 << 10
                    && self.options.as_ref().is_none_or(|o| o.iter().any(|x| x == s))
                    && (!presented(COLOR) || is_hex_color(s))
            }),
        }
    }
}

/// Refuses a schema field the manifest's API doesn't have yet (`what`, API minor).
type NeedsApi<'a> = &'a dyn Fn(&str, u64) -> Result<(), String>;

fn setting(key: &str, raw: &serde_json::value::RawValue, needs: NeedsApi) -> Result<SettingSchema, String> {
    setting_at(key, raw, 0, needs)
}

fn validate_setting_key(key: &str) -> Result<(), String> {
    if key.is_empty() || key.len() > 64 || !key.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) {
        return Err(format!("setting {key:?}: keys are 1–64 of [A-Za-z0-9._-]"));
    }
    Ok(())
}

fn setting_at(
    key: &str,
    raw: &serde_json::value::RawValue,
    depth: u8,
    needs: NeedsApi,
) -> Result<SettingSchema, String> {
    validate_setting_key(key)?;
    let value: Value = serde_json::from_str(raw.get()).map_err(|e| e.to_string())?;
    let o = value.as_object().ok_or_else(|| format!("setting {key:?}: expected an object"))?;
    let kind = o.get("type").and_then(Value::as_str).unwrap_or("");
    let options = match o.get("enum") {
        None => None,
        Some(Value::Array(a)) if kind == "string" && !a.is_empty() && a.len() <= 100 => Some(
            a.iter()
                .map(|v| v.as_str().map(str::to_owned).ok_or_else(|| format!("setting {key:?}: `enum` lists strings")))
                .collect::<Result<Vec<_>, _>>()?,
        ),
        Some(_) => return Err(format!("setting {key:?}: `enum` is 1–100 strings of a string setting")),
    };
    // Plain JSON Schema words that older IDEs ignored: still ignored for those manifests.
    let bounds = needs("", SETTING_CONTROLS_API).is_ok();
    let bound = |name: &str| -> Result<Option<f64>, String> {
        let Some(v) = o.get(name).filter(|_| bounds) else { return Ok(None) };
        if kind != "number" && kind != "integer" {
            return Err(format!("setting {key:?}: `{name}` is for a number or integer setting"));
        }
        match v.as_f64() {
            Some(n) if kind == "number" || n.fract() == 0.0 => Ok(Some(n)),
            _ => Err(format!("setting {key:?}: `{name}` is a number (an integer for an integer setting)")),
        }
    };
    let (minimum, maximum, step) = (bound("minimum")?, bound("maximum")?, bound("step")?);
    if minimum.zip(maximum).is_some_and(|(min, max)| min > max) {
        return Err(format!("setting {key:?}: `minimum` is above `maximum`"));
    }
    if step.is_some_and(|s| s <= 0.0) {
        return Err(format!("setting {key:?}: `step` is above 0"));
    }
    let mut items = None;
    let mut properties = Vec::new();
    let default = match kind {
        "boolean" => o.get("default").cloned().unwrap_or(Value::Bool(false)),
        "string" => o
            .get("default")
            .cloned()
            .unwrap_or_else(|| Value::String(options.as_ref().and_then(|o| o.first()).cloned().unwrap_or_default())),
        // Without a default, 0 brought within the bounds.
        "number" | "integer" => o.get("default").cloned().unwrap_or_else(|| {
            let n = maximum.map_or(0.0, |max| max.min(0.0)).max(minimum.unwrap_or(f64::MIN));
            if n.fract() == 0.0 { Value::from(n as i64) } else { Value::from(n) }
        }),
        "array" if depth == 0 => {
            #[derive(Deserialize)]
            struct ArraySchema {
                items: Box<serde_json::value::RawValue>,
            }
            let array: ArraySchema = serde_json::from_str(raw.get()).map_err(|e| e.to_string())?;
            let item = setting_at("item", &array.items, 1, needs)?;
            if item.kind != "string" && item.kind != "object" {
                return Err(format!("setting {key:?}: items must be strings or objects"));
            }
            items = Some(Box::new(item));
            o.get("default").cloned().unwrap_or_else(|| Value::Array(Vec::new()))
        }
        "object" if depth == 1 => {
            let fields = serde_json::from_str::<SchemaFile>(raw.get()).map_err(|e| e.to_string())?.properties;
            if fields.is_empty() || fields.len() > MAX_SETTINGS {
                return Err(format!("setting {key:?}: table needs 1–{MAX_SETTINGS} columns"));
            }
            properties = fields.iter().map(|(k, v)| setting_at(k, v, 2, needs)).collect::<Result<_, _>>()?;
            o.get("default").cloned().unwrap_or_else(|| {
                Value::Object(properties.iter().map(|p| (p.key.clone(), p.default.clone())).collect())
            })
        }
        _ => return Err(format!("setting {key:?}: unsupported setting type {kind:?}")),
    };
    let text = |name: &str, max: usize| -> Result<Option<String>, String> {
        match o.get(name) {
            None => Ok(None),
            Some(Value::String(s)) if s.len() <= max => Ok(Some(s.clone())),
            Some(_) => Err(format!("setting {key:?}: `{name}` is a string up to {max} bytes")),
        }
    };
    let example = match o.get("example") {
        None => None,
        Some(v) => {
            let e: SettingExample = serde_json::from_value(v.clone())
                .map_err(|e| format!("setting {key:?}: `example` is {{\"text\", \"style\"}}: {e}"))?;
            if e.text.is_empty() || e.text.len() > 300 {
                return Err(format!("setting {key:?}: `example.text` is 1–300 bytes"));
            }
            if e.style.len() > 32 || !e.style.chars().all(|c| c.is_ascii_lowercase()) {
                return Err(format!("setting {key:?}: `example.style` is a lowercase style name"));
            }
            Some(e)
        }
    };
    let gated = |field: &str| needs(&format!("setting {key:?}: `{field}`"), SETTING_CONTROLS_API);
    let presentation = match o.get("presentation") {
        None => None,
        Some(Value::String(p)) => {
            gated("presentation")?;
            Some(p.clone())
        }
        Some(_) => return Err(format!("setting {key:?}: `presentation` is one of {}", PRESENTATIONS.join(", "))),
    };
    let enum_options = match o.get("enumOptions") {
        None => Vec::new(),
        Some(v) => {
            gated("enumOptions")?;
            enum_options(key, v, options.as_deref(), depth)?
        }
    };
    let when = match o.get("when") {
        None => None,
        Some(v) => {
            gated("when")?;
            if depth != 0 {
                return Err(format!("setting {key:?}: `when` is for a setting of the page, not a list item or column"));
            }
            let w: SettingWhen = serde_json::from_value(v.clone()).map_err(|e| {
                format!("setting {key:?}: `when` is {{\"key\", \"equals\"}} or {{\"key\", \"in\"}}: {e}")
            })?;
            match (&w.equals, &w.one_of) {
                (Some(_), None) => {}
                (None, Some(values)) if (1..=100).contains(&values.len()) => {}
                _ => return Err(format!("setting {key:?}: `when` takes `equals` or `in` (1–100 values), not both")),
            }
            Some(w)
        }
    };
    let format = match o.get("format") {
        None => None,
        Some(Value::String(f)) if f == "uri" && kind == "string" => {
            needs(&format!("setting {key:?}: `format`"), SETTING_FORMAT_API)?;
            Some(f.clone())
        }
        Some(Value::String(_)) if kind != "string" => {
            return Err(format!("setting {key:?}: `format` is for a string setting"));
        }
        Some(_) => return Err(format!("setting {key:?}: `format` is \"uri\"")),
    };
    let s = SettingSchema {
        key: key.to_owned(),
        kind: kind.to_owned(),
        title: text("title", MAX_TITLE)?.unwrap_or_else(|| key.to_owned()),
        description: text("description", 4096)?,
        default,
        options,
        multiline: o.get("multiline").and_then(Value::as_bool).unwrap_or(false),
        group: text("group", MAX_TITLE)?,
        example,
        items,
        properties,
        presentation,
        enum_options,
        minimum,
        maximum,
        step,
        when,
        format,
    };
    if let Some(p) = &s.presentation {
        check_presentation(&s, p, depth)?;
    }
    if !s.accepts(&s.default) {
        return Err(format!("setting {key:?}: the default does not match its type"));
    }
    Ok(s)
}

/// `enumOptions`: exactly one entry per `enum` value, returned in `enum` order.
fn enum_options(key: &str, v: &Value, values: Option<&[String]>, depth: u8) -> Result<Vec<SettingOption>, String> {
    let values = values.ok_or_else(|| format!("setting {key:?}: `enumOptions` describes the values of `enum`"))?;
    let list: Vec<SettingOption> = serde_json::from_value(v.clone()).map_err(|e| {
        format!("setting {key:?}: `enumOptions` lists {{\"value\", \"label\", \"description\", \"icon\", \"iconDark\"}}: {e}")
    })?;
    let mut by_value = BTreeMap::new();
    for option in list {
        let at = format!("setting {key:?}: `enumOptions` {:?}", option.value);
        if option.label.trim().is_empty() || option.label.len() > MAX_TITLE {
            return Err(format!("{at}: `label` is 1–{MAX_TITLE} bytes"));
        }
        if option.description.as_ref().is_some_and(|d| d.trim().is_empty() || d.len() > 1024) {
            return Err(format!("{at}: `description` is 1–1024 bytes"));
        }
        for icon in option.icon.iter().chain(&option.icon_dark) {
            if icon.extension().is_none_or(|e| e != "svg") || icon.as_os_str().len() > 256 {
                return Err(format!("{at}: icons are package .svg files (paths up to 256 bytes)"));
            }
        }
        if option.icon_dark.is_some() && option.icon.is_none() {
            return Err(format!("{at}: `iconDark` needs `icon`"));
        }
        if option.icon.is_some() && depth > 1 {
            return Err(format!("{at}: option icons are for settings of the page and lists, not table columns"));
        }
        if !values.contains(&option.value) {
            return Err(format!("{at}: not a value of `enum`"));
        }
        let value = option.value.clone();
        if by_value.insert(value.clone(), option).is_some() {
            return Err(format!("setting {key:?}: `enumOptions` describes {value:?} twice"));
        }
    }
    values
        .iter()
        .map(|v| by_value.remove(v).ok_or_else(|| format!("setting {key:?}: `enumOptions` has no entry for {v:?}")))
        .collect()
}

/// Refuses a `presentation` that can't edit the setting.
fn check_presentation(s: &SettingSchema, p: &str, depth: u8) -> Result<(), String> {
    let key = &s.key;
    let needs = match p {
        "select" => (s.options.is_none()).then_some("a string setting with `enum`"),
        RADIO | SEGMENTED => (s.options.is_none() || depth != 0).then_some("a string setting of the page with `enum`"),
        SLIDER => (depth != 0 || !s.minimum.zip(s.maximum).is_some_and(|(min, max)| min < max))
            .then_some("a number or integer setting of the page with `minimum` below `maximum`"),
        COLOR => (s.kind != "string" || depth != 0 || s.options.is_some() || s.multiline)
            .then_some("a string setting of the page without `enum` or `multiline`; its value is #rrggbb"),
        CHECKBOX_LIST => (s.kind != "array" || s.items.as_ref().is_none_or(|i| i.options.is_none()))
            .then_some("an array whose `items` are strings with `enum`"),
        _ => {
            return Err(format!("setting {key:?}: unknown presentation {p:?} (one of {})", PRESENTATIONS.join(", ")));
        }
    };
    match needs {
        Some(needs) => Err(format!("setting {key:?}: presentation {p:?} is for {needs}")),
        None => Ok(()),
    }
}

/// Each `when` names another boolean, string or number setting of the page and values it can
/// take, without a cycle.
fn check_conditions(settings: &[SettingSchema]) -> Result<(), String> {
    let find = |key: &str| settings.iter().find(|s| s.key == key);
    for s in settings {
        let Some(w) = &s.when else { continue };
        let at = format!("setting {:?}: `when`", s.key);
        let target = find(&w.key).ok_or_else(|| format!("{at} names {:?}, not a setting of this page", w.key))?;
        if target.key == s.key {
            return Err(format!("{at} names the setting itself"));
        }
        if !["boolean", "string", "number", "integer"].contains(&target.kind.as_str()) {
            return Err(format!("{at} names {:?}; name a boolean, string or number setting", w.key));
        }
        if let Some(v) = w.values().find(|v| !target.accepts(v)) {
            return Err(format!("{at}: {v} is not a value of {:?}", w.key));
        }
    }
    for s in settings {
        let mut seen = BTreeSet::new();
        let mut at = s;
        while let Some(w) = &at.when {
            if !seen.insert(at.key.as_str()) {
                return Err(format!("setting {:?}: `when` conditions form a cycle", s.key));
            }
            at = find(&w.key).unwrap_or(at);
        }
    }
    Ok(())
}

/// The validated settings of a `[contributes.settings]` schema file.
pub fn parse_settings_schema(text: &str) -> Result<Vec<SettingSchema>, String> {
    parse_page(text, &|_, _| Ok(()))
}

fn parse_page(text: &str, needs: NeedsApi) -> Result<Vec<SettingSchema>, String> {
    let file: SchemaFile = serde_json::from_str(text).map_err(|e| e.to_string())?;
    if file.properties.len() > MAX_SETTINGS {
        return Err(format!("more than {MAX_SETTINGS} settings"));
    }
    let settings = file.properties.iter().map(|(k, v)| setting(k, v, needs)).collect::<Result<Vec<_>, _>>()?;
    check_conditions(&settings)?;
    Ok(settings)
}

/// Reads and sanitises the option icons of the page's settings (and of their list items).
fn setting_icons(pkg: &Package, settings: &[SettingSchema], out: &mut UiDecl) -> Result<(), String> {
    for s in settings {
        let options = if s.enum_options.is_empty() {
            s.items.as_ref().map_or(&[][..], |i| &i.enum_options[..])
        } else {
            &s.enum_options[..]
        };
        for (index, option) in options.iter().enumerate() {
            for (path, dark) in [(option.icon.as_ref(), false), (option.icon_dark.as_ref(), true)] {
                let Some(path) = path else { continue };
                if out.assets.len() >= MAX_SETTING_ICONS {
                    return Err(format!("settings: more than {MAX_SETTING_ICONS} option icons"));
                }
                let svg = super::icons::read_icon(pkg, path, super::icons::MAX_SVG)
                    .map_err(|e| format!("setting {:?}: {e}", s.key))?;
                out.assets.push((setting_icon_asset(&s.key, index, dark), svg));
                out.files.push(path.clone());
            }
        }
    }
    Ok(())
}

fn check_settings_actions(pkg: &Package, actions: &[SettingsAction], fields: &[SettingSchema]) -> Result<(), String> {
    if actions.len() > 32 {
        return Err("settings: at most 32 actions per page".into());
    }
    for action in actions {
        title_ok(&action.title)?;
        declared_command(pkg, SETTINGS, &action.command)?;
        if let Some(key) = &action.key {
            pkg.manifest.needs_api("settings action key", SETTINGS_ACTIONS_API)?;
            if !fields.iter().any(|field| &field.key == key) {
                return Err(format!("settings: action {:?} references unknown key {key:?} on this page", action.title));
            }
        }
    }
    Ok(())
}

pub(super) fn settings(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: SettingsDecl = decode(SETTINGS, decl)?;
    let group = match d.group.as_deref() {
        None => None,
        Some(g) => {
            pkg.manifest.needs_api("contributes.settings.group", SETTINGS_GROUP_API)?;
            if !SETTINGS_GROUPS.contains(&g) {
                return Err(format!("settings: unknown group {g:?} (one of {})", SETTINGS_GROUPS.join(", ")));
            }
            (g != "plugins").then(|| g.to_owned())
        }
    };
    if d.schema.is_some() == !d.pages.is_empty() {
        return Err("settings: use either `schema` or nonempty `pages`".into());
    }
    if d.pages.len() > 32 {
        return Err("settings: at most 32 pages".into());
    }
    let title = d.title.unwrap_or_else(|| pkg.manifest.name.clone());
    title_ok(&title)?;
    let mut files = Vec::new();
    let mut keys = BTreeSet::new();
    let needs = |what: &str, minor: u64| pkg.manifest.needs_api(what, minor);
    let mut load = |path: &Path| -> Result<Vec<SettingSchema>, String> {
        let properties = parse_page(&pkg.read_text(path)?, &needs).map_err(|e| format!("{}: {e}", path.display()))?;
        for p in &properties {
            if !keys.insert(p.key.clone()) {
                return Err(format!("settings: duplicate key {:?} across pages", p.key));
            }
            if p.group.is_some() || p.kind == "array" {
                pkg.manifest.needs_api("settings: groups / arrays", 3)?;
            }
        }
        if keys.len() > MAX_SETTINGS {
            return Err(format!("more than {MAX_SETTINGS} settings"));
        }
        files.push(path.to_path_buf());
        Ok(properties)
    };
    let mut properties = Vec::new();
    let mut pages = Vec::new();
    if let Some(path) = d.schema {
        properties = load(&path)?;
        if let Some(actions) = &d.actions {
            pkg.manifest.needs_api("contributes.settings.actions", SETTINGS_ACTIONS_API)?;
            check_settings_actions(pkg, actions, &properties)?;
        }
    } else {
        if d.actions.is_some() {
            return Err("settings: use `pages.actions` for actions on child pages".into());
        }
        pkg.manifest.needs_api("contributes.settings.pages", 3)?;
        let mut ids = BTreeSet::new();
        for p in d.pages {
            validate_item_id(&p.id, "settings page id")?;
            if p.id.contains('.') || !ids.insert(p.id.clone()) {
                return Err(format!("settings: page id {:?} must be unique and contain no dots", p.id));
            }
            title_ok(&p.title)?;
            let fields = load(&p.schema)?;
            check_settings_actions(pkg, &p.actions, &fields)?;
            properties.extend(fields.clone());
            pages.push(serde_json::json!({
                "id": p.id, "title": p.title, "properties": fields, "actions": p.actions,
            }));
        }
    }
    let mut decl = UiDecl::new(
        "settings",
        title.clone(),
        serde_json::json!({
            "title": title, "properties": properties, "pages": pages,
        }),
    );
    if let Some(actions) = d.actions {
        decl.json["actions"] = serde_json::json!(actions);
    }
    if let Some(group) = group {
        decl.json["group"] = Value::String(group);
    }
    decl.files = files;
    setting_icons(pkg, &properties, &mut decl)?;
    if !decl.assets.is_empty() {
        // A changed SVG must reproject even when its declared path stays the same.
        let bytes = serde_json::to_vec(&decl.assets).map_err(|e| e.to_string())?;
        decl.json["iconRevision"] = Value::String(blake3::hash(&bytes).to_hex().to_string());
    }
    Ok(decl)
}

fn title_ok(t: &str) -> Result<(), String> {
    title(SETTINGS, t)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ViewDecl {
    id: String,
    title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default = "right")]
    location: String,
    /// Place the tool window in the secondary split of its dock (`left` → Left Bottom,
    /// `right` → Right Bottom, `bottom` → Bottom Right).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secondary: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
    /// Show the selected tree/list item's detail-provider tabs beside it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    detail: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    review: bool,
    #[serde(rename = "reviewInEditor", default, skip_serializing_if = "std::ops::Not::not")]
    review_in_editor: bool,
    /// `default` or `none` (tool-window web views that render their own header row).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    header: Option<String>,
    /// A web page of the package (`web/index.html`) instead of content the code renders.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    web: Option<String>,
    /// Origins the web page may embed in `<iframe>`s (API 1.16).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    frames: Vec<String>,
}

/// Most origins one web page may declare in `frames`.
const MAX_FRAMES: usize = 16;

/// Checks a web page's `frames` and returns them as origins (`https://host[:port]`).
/// Each is HTTPS, or HTTP to a loopback host, and must be covered by a `net:` or
/// `net.http:` capability of the manifest, so the install page lists it; the page
/// gets only the ones the user granted.
fn frame_origins(pkg: &Package, frames: &[String], web: bool, what: &str) -> Result<Vec<String>, String> {
    if frames.is_empty() {
        return Ok(Vec::new());
    }
    pkg.manifest.needs_api(&format!("{what}: `frames`"), 16)?;
    if !web {
        return Err(format!("{what}: `frames` is for a web page (`web`)"));
    }
    if frames.len() > MAX_FRAMES {
        return Err(format!("{what}: at most {MAX_FRAMES} `frames`"));
    }
    let mut origins = Vec::new();
    for frame in frames {
        let origin = frame_origin(frame).map_err(|e| format!("{what}: frames: {frame:?}: {e}"))?;
        let cap = frame_net_capability(&origin).map_err(|e| format!("{what}: frames: {frame:?}: {e}"))?;
        if !pkg.manifest.capabilities.all().any(|c| c.covers(&cap)) {
            return Err(format!("{what}: frames: {frame:?} needs the `{cap}` capability (required or optional)"));
        }
        if !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    Ok(origins)
}

// A CSP port wildcard is not a URL port. Accept only these literal sources.
fn wildcard_frame_host(frame: &str) -> Option<&str> {
    match frame {
        "http://localhost:*" => Some("localhost"),
        "http://127.0.0.1:*" => Some("127.0.0.1"),
        _ => None,
    }
}

pub(super) fn frame_net_capability(origin: &str) -> Result<ide_extension::Capability, String> {
    if let Some(host) = wildcard_frame_host(origin) {
        return Ok(ide_extension::Capability::Net(host.into()));
    }
    ide_plugin::net_capability(origin)
}

/// One HTTP(S) origin, or a supported CSP source with a loopback port wildcard.
fn frame_origin(frame: &str) -> Result<String, String> {
    if wildcard_frame_host(frame).is_some() {
        return Ok(frame.to_owned());
    }
    let url = url::Url::parse(frame).map_err(|e| format!("not a URL ({e})"))?;
    let loopback = matches!(
        url.host(),
        Some(url::Host::Domain("localhost")) | Some(url::Host::Ipv4(std::net::Ipv4Addr::LOCALHOST))
    ) || url.host() == Some(url::Host::Ipv6(std::net::Ipv6Addr::LOCALHOST));
    match url.scheme() {
        "https" => {}
        "http" if loopback => {}
        _ => return Err("an origin is https://, or http:// to localhost".into()),
    }
    if url.host_str().is_none_or(|h| h.contains('*')) {
        return Err("name one exact host".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("no user name or password".into());
    }
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err("an origin only: no path, query or fragment".into());
    }
    Ok(url.origin().ascii_serialization())
}

/// The files of a `web` entry, or a check that the code renders the view.
fn web_or_code(pkg: &Package, web: Option<&str>, what: &str) -> Result<Vec<PathBuf>, String> {
    match web {
        Some(entry) => super::web::web_files(pkg, entry, what),
        None if pkg.manifest.wasm.is_none() => {
            Err(format!("{what}: give a web page (`web`) or the code that renders it (`wasm`)"))
        }
        None => Ok(Vec::new()),
    }
}

pub(super) fn view(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let mut d: ViewDecl = decode(VIEWS, decl)?;
    validate_item_id(&d.id, "view id")?;
    title(VIEWS, &d.title)?;
    if let Some(group) = &d.group {
        pkg.manifest.needs_api("contributes.views.group", 3)?;
        validate_item_id(group, "view group")?;
    }
    if let Some(when) = &d.when {
        pkg.manifest.needs_api("contributes.views.when", 3)?;
        validate_when(when).map_err(|e| format!("contributes.views: {e}"))?;
    }

    let files = web_or_code(pkg, d.web.as_deref(), &format!("view {:?}", d.id))?;
    d.frames = frame_origins(pkg, &d.frames, d.web.is_some(), &format!("view {:?}", d.id))?;
    if !["left", "right", "bottom", SERVICES_LOCATION].contains(&d.location.as_str()) {
        return Err(format!("view {:?}: `location` is left, right, bottom or services", d.id));
    }
    if d.location == SERVICES_LOCATION {
        pkg.manifest.needs_api(&format!("view {:?}: `location = \"services\"`", d.id), 3)?;
        if d.web.is_some() {
            return Err(format!("view {:?}: a services view is rendered by the plugin's code (no `web`)", d.id));
        }
    }
    if d.secondary.is_some() {
        pkg.manifest.needs_api("contributes.views.secondary", 3)?;
        if d.location == SERVICES_LOCATION {
            return Err(format!("view {:?}: `secondary` does not apply to a services view", d.id));
        }
    }
    if d.review_in_editor {
        pkg.manifest.needs_api("contributes.views.reviewInEditor", 24)?;
        if !d.review {
            return Err(format!("view {:?}: `reviewInEditor` requires `review = true`", d.id));
        }
    }
    if d.review {
        pkg.manifest.needs_api("contributes.views.review", 23)?;
        if d.detail || d.web.is_some() || d.location == SERVICES_LOCATION {
            return Err(format!("view {:?}: review needs a native tool window without detail tabs", d.id));
        }
    }
    if d.detail {
        pkg.manifest.needs_api(&format!("view {:?}: `detail`", d.id), 3)?;
        if d.web.is_some() {
            return Err(format!("view {:?}: `detail` needs a tree or list rendered by the plugin (no `web`)", d.id));
        }
    }
    if let Some(header) = &d.header {
        pkg.manifest.needs_api("contributes.views.header", 3)?;
        if header != "default" && header != "none" {
            return Err(format!("view {:?}: `header` is default or none", d.id));
        }
        if header == "none" && (d.web.is_none() || d.group.is_some()) {
            return Err(format!(
                "view {:?}: `header = \"none\"` is only for ungrouped tool-window web views (`web`)",
                d.id
            ));
        }
    }
    if d.icon.as_ref().is_some_and(|i| i.len() > 64) {
        return Err(format!("view {:?}: icon names are up to 64 bytes", d.id));
    }
    let mut out = UiDecl::new(d.id.clone(), d.title.clone(), json(&d)?);
    out.files = files;
    if let Some(icon) = d.icon.as_deref().filter(|i| i.ends_with(".svg")) {
        let path = std::path::PathBuf::from(icon);
        let svg = super::icons::read_icon(pkg, &path, super::icons::MAX_SVG)?;
        out.assets.push((view_icon_asset(&d.id), svg));
        out.files.push(path);
    }
    Ok(out)
}

pub fn view_icon_asset(id: &str) -> String {
    format!("viewIcon/{id}")
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CustomEditorDecl {
    id: String,
    title: String,
    patterns: Vec<String>,
    #[serde(default = "default_priority")]
    priority: String,
    /// `tab`: the file opens in this editor's own tab. `split` / `preview`:
    /// the file opens in the text editor with this editor beside it (Editor /
    /// Editor and Preview / Preview); the value is the layout files start in.
    #[serde(default = "default_layout")]
    layout: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    web: Option<String>,
    /// Origins the web page may embed (API 1.16).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    frames: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    binary: Option<bool>,
}

/// A plugin can opt its empty, read-only content tabs into a load/close lifecycle.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocumentSessionDecl {
    load_action: String,
    close_action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<DocumentLabel>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocumentLabel {
    editor: String,
    suffix: String,
    setting: String,
}

pub(super) fn document_session(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: DocumentSessionDecl = decode(DOCUMENT_SESSIONS, decl)?;
    validate_item_id(&d.load_action, "load action")?;
    validate_item_id(&d.close_action, "close action")?;
    if d.load_action == d.close_action || pkg.manifest.declarations(DOCUMENT_SESSIONS).len() > 1 {
        return Err("documentSessions needs one declaration with distinct load and close actions".into());
    }
    if let Some(label) = &d.label {
        validate_setting_key(&label.setting)?;
        let ext = label.suffix.strip_prefix('.').unwrap_or_default();
        if !(1..=32).contains(&ext.len()) || !ext.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()) {
            return Err("documentSessions: expected a literal lowercase file suffix".into());
        }
        // A label must not disguise launcher and script extensions as documents.
        if matches!(
            ext,
            "exe"
                | "com"
                | "bat"
                | "cmd"
                | "ps1"
                | "vbs"
                | "vbe"
                | "js"
                | "jse"
                | "wsf"
                | "wsh"
                | "msi"
                | "msp"
                | "lnk"
                | "url"
                | "scr"
                | "hta"
                | "pif"
                | "cpl"
                | "reg"
                | "scf"
                | "app"
                | "command"
                | "desktop"
                | "sh"
                | "bash"
                | "zsh"
                | "jar"
                | "py"
                | "rb"
                | "pl"
        ) {
            return Err("documentSessions: cannot shorten executable file names".into());
        }
        let pattern = format!("*{}", label.suffix);
        let owns = pkg.manifest.declarations(CUSTOM_EDITORS).into_iter().any(|v| {
            decode::<CustomEditorDecl>(CUSTOM_EDITORS, v).is_ok_and(|e| {
                e.id == label.editor
                    && e.binary == Some(true)
                    && e.priority == "default"
                    && e.layout == "tab"
                    && e.patterns.contains(&pattern)
            })
        });
        if !owns {
            return Err("documentSessions: suffix must match the plugin's default binary editor".into());
        }
    }
    Ok(UiDecl::new("session", "Document session", json(&d)?))
}

fn default_priority() -> String {
    "default".into()
}

fn default_layout() -> String {
    "tab".into()
}

/// File name globs (`*.csv`, `{a,b}.json`): no directories.
pub(super) fn file_patterns(patterns: &[String], what: &str) -> Result<(), String> {
    if patterns.is_empty() || patterns.len() > MAX_PATTERNS {
        return Err(format!("{what}: 1–{MAX_PATTERNS} file name `patterns`"));
    }
    for p in patterns {
        if p.is_empty() || p.len() > 128 || p.contains(['/', '\\']) || globset::Glob::new(p).is_err() {
            return Err(format!("{what}: invalid file name pattern {p:?}"));
        }
    }
    Ok(())
}

pub(super) fn custom_editor(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let mut d: CustomEditorDecl = decode(CUSTOM_EDITORS, decl)?;
    validate_item_id(&d.id, "custom editor id")?;
    title(CUSTOM_EDITORS, &d.title)?;
    let what = format!("custom editor {:?}", d.id);
    let files = web_or_code(pkg, d.web.as_deref(), &what)?;
    d.frames = frame_origins(pkg, &d.frames, d.web.is_some(), &what)?;
    file_patterns(&d.patterns, &what)?;
    if d.priority != "default" && d.priority != "option" {
        return Err(format!("{what}: `priority` is default or option"));
    }
    if !["tab", "split", "preview", "tabs"].contains(&d.layout.as_str()) {
        return Err(format!("{what}: `layout` is tab, split, preview or tabs"));
    }
    if d.layout == "tabs" {
        pkg.manifest.needs_api("contributes.customEditors.layout = \"tabs\"", 24)?;
    }
    if let Some(binary) = d.binary {
        pkg.manifest.needs_api("contributes.customEditors.binary", 16)?;
        if binary && (d.web.is_none() || d.layout != "tab") {
            return Err(format!("{what}: `binary` requires a web editor with `layout = \"tab\"`"));
        }
    }
    let mut out = UiDecl::new(d.id.clone(), d.title.clone(), json(&d)?);
    out.files = files;
    Ok(out)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct EditorPanelDecl {
    id: String,
    web: String,
    width: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
    /// Origins the page may embed (API 1.16).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    frames: Vec<String>,
}

const EDITOR_PANEL_WIDTH: std::ops::RangeInclusive<u32> = 40..=400;

/// `[[contributes.editorPanels]]` (API 1.9): a web page at the right edge of every
/// editor group, beside its text editor. It sees each file the group shows, so it
/// needs `editor.read`.
pub(super) fn editor_panel(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let mut d: EditorPanelDecl = decode(EDITOR_PANELS, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{EDITOR_PANELS}"), 9)?;
    validate_item_id(&d.id, "editor panel id")?;
    let what = format!("editor panel {:?}", d.id);
    if !EDITOR_PANEL_WIDTH.contains(&d.width) {
        return Err(format!("{what}: `width` is {}–{} pixels", EDITOR_PANEL_WIDTH.start(), EDITOR_PANEL_WIDTH.end()));
    }
    if let Some(when) = &d.when {
        validate_when(when).map_err(|e| format!("{what}: {e}"))?;
    }
    if !pkg.manifest.capabilities.all().any(|c| *c == ide_extension::Capability::EditorRead) {
        return Err(format!("{what}: needs the `editor.read` capability (the page sees the files editors show)"));
    }
    let files = super::web::web_files(pkg, &d.web, &what)?;
    d.frames = frame_origins(pkg, &d.frames, true, &what)?;
    let mut out = UiDecl::new(d.id.clone(), d.id.clone(), json(&d)?);
    out.files = files;
    Ok(out)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct OverlayDecl {
    id: String,
    web: String,
    width: u32,
    height: u32,
    #[serde(default = "default_overlay_anchor")]
    anchor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
    #[serde(default = "default_true")]
    interactive: bool,
}

fn default_overlay_anchor() -> String {
    "bottom-right".into()
}

fn default_true() -> bool {
    true
}

/// Where an overlay can sit in the window (the page may move it to another).
pub const OVERLAY_ANCHORS: [&str; 9] = [
    "top-left",
    "top-center",
    "top-right",
    "middle-left",
    "center",
    "middle-right",
    "bottom-left",
    "bottom-center",
    "bottom-right",
];
const OVERLAY_SIZE: std::ops::RangeInclusive<u32> = 40..=800;

/// `[[contributes.overlays]]` (API 1.18): a web page floating over the workbench at
/// one of nine anchors, shown while `when` holds. It never takes the keyboard focus,
/// sits under dialogs and popups, and sees nothing of the IDE, so it needs no
/// capability.
pub(super) fn overlay(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: OverlayDecl = decode(OVERLAYS, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{OVERLAYS}"), 18)?;
    validate_item_id(&d.id, "overlay id")?;
    let what = format!("overlay {:?}", d.id);
    for (name, value) in [("width", d.width), ("height", d.height)] {
        if !OVERLAY_SIZE.contains(&value) {
            return Err(format!("{what}: `{name}` is {}–{} pixels", OVERLAY_SIZE.start(), OVERLAY_SIZE.end()));
        }
    }
    if !OVERLAY_ANCHORS.contains(&d.anchor.as_str()) {
        return Err(format!("{what}: `anchor` is one of {}", OVERLAY_ANCHORS.join(", ")));
    }
    if let Some(when) = &d.when {
        validate_when(when).map_err(|e| format!("{what}: {e}"))?;
    }
    let files = super::web::web_files(pkg, &d.web, &what)?;
    let mut out = UiDecl::new(d.id.clone(), d.id.clone(), json(&d)?);
    out.files = files;
    Ok(out)
}

fn unique_web_id(pkg: &Package, own: &str, id: &str, what: &str) -> Result<(), String> {
    for point in WEB_POINTS.into_iter().filter(|point| *point != own) {
        if pkg.manifest.declarations(point).iter().any(|v| v.get("id").and_then(|i| i.as_str()) == Some(id)) {
            return Err(format!("{what}: {point} already declares the same id"));
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CaretEffectDecl {
    id: String,
    web: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
}

/// `[[contributes.caretEffects]]` (API 1.26): a non-interactive page per text editor.
pub(super) fn caret_effect(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: CaretEffectDecl = decode(CARET_EFFECTS, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{CARET_EFFECTS}"), 26)?;
    validate_item_id(&d.id, "caret effect id")?;
    let what = format!("caret effect {:?}", d.id);
    if pkg
        .manifest
        .declarations(CARET_EFFECTS)
        .iter()
        .filter(|v| v.get("id").and_then(|i| i.as_str()) == Some(&d.id))
        .nth(1)
        .is_some()
    {
        return Err(format!("{what}: duplicate caret effect id"));
    }
    unique_web_id(pkg, CARET_EFFECTS, &d.id, &what)?;
    if let Some(when) = &d.when {
        validate_when(when).map_err(|e| format!("{what}: {e}"))?;
    }
    let files = super::web::web_files(pkg, &d.web, &what)?;
    let mut out = UiDecl::new(d.id.clone(), d.id.clone(), json(&d)?);
    out.files = files;
    Ok(out)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ProgressBarSurface {
    StatusBar,
    TaskList,
    ModalDialog,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ProgressBarDecl {
    id: String,
    web: String,
    width: u32,
    height: u32,
    // Defaults to `["status-bar"]` when omitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    surfaces: Option<Vec<ProgressBarSurface>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
}

const PROGRESS_BAR_WIDTH: std::ops::RangeInclusive<u32> = 40..=400;
const PROGRESS_BAR_HEIGHT: std::ops::RangeInclusive<u32> = 4..=32;

/// `[[contributes.progressBar]]` (API 1.23): a web page for background task progress
/// (`"status-bar"` by default; `"task-list"` and `"modal-dialog"` added in API 1.28).
pub(super) fn progress_bar(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: ProgressBarDecl = decode(PROGRESS_BAR, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{PROGRESS_BAR}"), 23)?;
    validate_item_id(&d.id, "progress bar id")?;
    let what = format!("progress bar {:?}", d.id);
    if let Some(surfaces) = &d.surfaces {
        if surfaces.is_empty() {
            return Err(format!("{what}: `surfaces` must not be empty"));
        }
        let mut seen = BTreeSet::new();
        for &surface in surfaces {
            if !seen.insert(surface) {
                return Err(format!("{what}: duplicate surface in `surfaces`"));
            }
        }
        if surfaces.contains(&ProgressBarSurface::TaskList) {
            pkg.manifest.needs_api(&format!("{what}: `task-list` surface"), 28)?;
        }
        if surfaces.contains(&ProgressBarSurface::ModalDialog) {
            pkg.manifest.needs_api(&format!("{what}: `modal-dialog` surface"), 28)?;
        }
    }
    unique_web_id(pkg, PROGRESS_BAR, &d.id, &what)?;
    for (name, value, range) in [("width", d.width, PROGRESS_BAR_WIDTH), ("height", d.height, PROGRESS_BAR_HEIGHT)] {
        if !range.contains(&value) {
            return Err(format!("{what}: `{name}` is {}–{} pixels", range.start(), range.end()));
        }
    }
    if let Some(when) = &d.when {
        validate_when(when).map_err(|e| format!("{what}: {e}"))?;
    }
    let files = super::web::web_files(pkg, &d.web, &what)?;
    let mut out = UiDecl::new(d.id.clone(), d.id.clone(), json(&d)?);
    out.files = files;
    Ok(out)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DialogDecl {
    id: String,
    title: String,
    web: String,
    width: u32,
    height: u32,
    /// API 1.21: a lightweight popup (the title in its header, no title bar) that closes when
    /// the user clicks outside it or switches to another window, as Search Everywhere does.
    #[serde(default, skip_serializing_if = "is_false")]
    popup: bool,
    /// API 1.24: a persistent dialog that leaves the workbench interactive.
    #[serde(default, skip_serializing_if = "is_false")]
    modeless: bool,
    /// API 1.28: closes the modal dialog when clicking outside it in the IDE window,
    /// without closing when the application window loses focus (unlike `popup = true`).
    #[serde(rename = "dismissOnOutsideClick", default, skip_serializing_if = "is_false")]
    dismiss_on_outside_click: bool,
}

const DIALOG_WIDTH: std::ops::RangeInclusive<u32> = 320..=1600;
const DIALOG_HEIGHT: std::ops::RangeInclusive<u32> = 200..=1200;

/// `[[contributes.dialogs]]` (API 1.18): a package web page in a resizable IDE dialog,
/// opened by the plugin with `views.reveal(id)`. The dialog is modal by default.
/// API 1.24 also lets a declared modeless dialog open from a background event.
/// Like a web view, it sees nothing of the IDE beyond its messages and needs no capability.
pub(super) fn dialog(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: DialogDecl = decode(DIALOGS, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{DIALOGS}"), 18)?;
    validate_item_id(&d.id, "dialog id")?;
    let what = format!("dialog {:?}", d.id);
    if d.popup {
        pkg.manifest.needs_api(&format!("{what}: `popup`"), 21)?;
    }
    if d.modeless {
        pkg.manifest.needs_api(&format!("{what}: `modeless`"), 24)?;
        if d.popup {
            return Err(format!("{what}: `modeless` cannot be combined with `popup`"));
        }
    }
    if d.dismiss_on_outside_click {
        pkg.manifest.needs_api(&format!("{what}: `dismissOnOutsideClick`"), 28)?;
        if d.modeless {
            return Err(format!("{what}: `dismissOnOutsideClick` cannot be combined with `modeless`"));
        }
    }
    // `views.reveal(id)` opens it, so it can't share an id with a tool window.
    if pkg.manifest.declarations(VIEWS).iter().any(|v| v.get("id").and_then(|i| i.as_str()) == Some(&d.id)) {
        return Err(format!("{what}: a view has the same id"));
    }
    if d.title.trim().is_empty() || d.title.len() > 256 {
        return Err(format!("{what}: `title` is 1–256 bytes"));
    }
    for (name, value, range) in [("width", d.width, DIALOG_WIDTH), ("height", d.height, DIALOG_HEIGHT)] {
        if !range.contains(&value) {
            return Err(format!("{what}: `{name}` is {}–{} pixels", range.start(), range.end()));
        }
    }
    let files = super::web::web_files(pkg, &d.web, &what)?;
    let mut out = UiDecl::new(d.id.clone(), d.title.clone(), json(&d)?);
    out.files = files;
    Ok(out)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WebTabDecl {
    id: String,
    #[serde(default, skip_serializing_if = "is_false")]
    review: bool,
    title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon_dark: Option<String>,
    web: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    frames: Vec<String>,
    #[serde(default = "default_true")]
    keep_alive: bool,
    #[serde(default = "default_true")]
    restorable: bool,
}

/// Asset id of a web tab's SVG icon (`dark`: its dark-theme variant).
pub fn web_tab_icon_asset(id: &str, dark: bool) -> String {
    format!("webTabIcon/{id}/{}", if dark { "dark" } else { "light" })
}

/// `[[contributes.webTabs]]` (API 1.23): a reusable package web page opened as keyed
/// editor tabs via `views.open-web-tab`. Supports keep-alive, session restore, split
/// placement, focus control, per-tab messaging, and trailing status badges.
pub(super) fn web_tab(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let mut d: WebTabDecl = decode(WEB_TABS, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{WEB_TABS}"), 23)?;
    validate_item_id(&d.id, "web tab id")?;
    let what = format!("web tab {:?}", d.id);
    if pkg
        .manifest
        .declarations(WEB_TABS)
        .iter()
        .filter(|v| v.get("id").and_then(|i| i.as_str()) == Some(&d.id))
        .nth(1)
        .is_some()
    {
        return Err(format!("{what}: duplicate web tab id"));
    }
    // `CLONE_SOURCES` keys are namespaced as `cloneSources/<id>` and cannot collide.
    for point in [VIEWS, CUSTOM_EDITORS, EDITOR_PANELS, OVERLAYS, DIALOGS, RUN_CONFIG_TYPES] {
        if pkg.manifest.declarations(point).iter().any(|v| v.get("id").and_then(|i| i.as_str()) == Some(&d.id)) {
            return Err(format!("{what}: {point} already declares the same id"));
        }
    }
    title(WEB_TABS, &d.title)?;
    if d.review {
        pkg.manifest.needs_api("contributes.webTabs.review", 26)?;
        if pkg.manifest.wasm.is_none() {
            return Err(format!("{what}: review needs a plugin with code"));
        }
    }
    let mut files = super::web::web_files(pkg, &d.web, &what)?;
    d.frames = frame_origins(pkg, &d.frames, true, &what)?;
    let mut assets = Vec::new();
    if let Some(icon) = &d.icon {
        if icon.ends_with(".svg") {
            let path = PathBuf::from(icon);
            let svg = super::icons::read_icon(pkg, &path, super::icons::MAX_SVG)?;
            files.push(path);
            assets.push((web_tab_icon_asset(&d.id, false), svg));
        } else if icon.trim().is_empty() || icon.len() > 128 || icon.chars().any(char::is_control) {
            return Err(format!("{what}: `icon` is 1–128 bytes without controls"));
        }
    }
    if let Some(dark) = &d.icon_dark {
        if !d.icon.as_deref().is_some_and(|i| i.ends_with(".svg")) || !dark.ends_with(".svg") {
            return Err(format!("{what}: `iconDark` requires an .svg `icon` and an .svg path"));
        }
        let path = PathBuf::from(dark);
        let svg = super::icons::read_icon(pkg, &path, super::icons::MAX_SVG)?;
        files.push(path);
        assets.push((web_tab_icon_asset(&d.id, true), svg));
    }
    let mut out = UiDecl::new(d.id.clone(), d.title.clone(), json(&d)?);
    out.files = files;
    out.assets = assets;
    Ok(out)
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunConfigTypeDecl {
    id: String,
    label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon_dark: Option<String>,
    web: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    layout: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    debug_adapter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    terminal: Option<bool>,
    #[serde(default, skip_serializing_if = "is_false")]
    owns_working_directory: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    owns_environment: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    owns_before_launch: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prepare_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    match_config_prefix: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    defaults: BTreeMap<String, String>,
}

const RUN_CONFIG_HEIGHT: std::ops::RangeInclusive<u32> = 120..=1200;

/// `[[contributes.runConfigTypes]]` (API 1.20): a custom Run/Debug Configurations
/// form rendered by a package web page (`openidea.runConfig`).
pub(super) fn run_config_type(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: RunConfigTypeDecl = decode(RUN_CONFIG_TYPES, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{RUN_CONFIG_TYPES}"), 20)?;
    if d.owns_before_launch {
        pkg.manifest.needs_api("runConfigTypes.ownsBeforeLaunch", 21)?;
    }
    validate_item_id(&d.id, "run config type id")?;
    let what = format!("run config type {:?}", d.id);
    for point in [VIEWS, CUSTOM_EDITORS, EDITOR_PANELS, OVERLAYS, DIALOGS, WEB_TABS] {
        if pkg.manifest.declarations(point).iter().any(|v| v.get("id").and_then(|i| i.as_str()) == Some(&d.id)) {
            return Err(format!("{what}: {point} already declares the same id"));
        }
    }
    if d.label.trim().is_empty() || d.label.len() > MAX_TITLE {
        return Err(format!("{what}: `label` is 1–{MAX_TITLE} bytes"));
    }
    if let Some(desc) = &d.description
        && (desc.trim().is_empty() || desc.len() > MAX_TITLE)
    {
        return Err(format!("{what}: `description` is 1–{MAX_TITLE} bytes"));
    }
    if let Some(group) = &d.group
        && (group.trim().is_empty() || group.len() > 128)
    {
        return Err(format!("{what}: `group` is 1–128 bytes"));
    }
    if let Some(layout) = &d.layout
        && layout != "embedded"
        && layout != "full"
    {
        return Err(format!("{what}: `layout` is embedded or full"));
    }
    if let Some(height) = d.height
        && !RUN_CONFIG_HEIGHT.contains(&height)
    {
        return Err(format!("{what}: `height` is {}–{} pixels", RUN_CONFIG_HEIGHT.start(), RUN_CONFIG_HEIGHT.end()));
    }
    if let Some(cmd) = &d.command {
        let trimmed = cmd.trim();
        if trimmed != cmd
            || trimmed.is_empty()
            || trimmed.len() > 256
            || trimmed.chars().any(|c| c.is_whitespace() || c.is_control() || "|&;<>$`()".contains(c))
            || (trimmed.contains(['/', '\\']) && !Path::new(trimmed).is_absolute())
        {
            return Err(format!(
                "{what}: `command` must be a 1–256 byte program name or absolute path without whitespace or shell syntax"
            ));
        }
    }
    if !d.args.is_empty() && d.command.is_none() {
        return Err(format!("{what}: `args` requires `command`"));
    }
    if d.args.len() > 64 || d.args.iter().any(|a| a.len() > 4096 || a.contains('\0')) {
        return Err(format!("{what}: at most 64 arguments of up to 4096 bytes without NUL"));
    }
    if let Some(adapter) = &d.debug_adapter
        && (adapter.is_empty() || adapter.len() > 128 || adapter.chars().any(|c| c.is_whitespace() || c == '\0'))
    {
        return Err(format!("{what}: `debugAdapter` is 1–128 bytes without whitespace"));
    }
    if let Some(cmd) = &d.prepare_command {
        declared_command(pkg, RUN_CONFIG_TYPES, cmd)?;
    }
    if let Some(prefix) = &d.match_config_prefix
        && (prefix.len() > 128 || prefix.contains('\0'))
    {
        return Err(format!("{what}: `matchConfigPrefix` is up to 128 bytes without NUL"));
    }
    if d.defaults.len() > 64
        || d.defaults
            .iter()
            .any(|(k, v)| k.is_empty() || k.len() > 128 || k.contains('\0') || v.len() > 16384 || v.contains('\0'))
    {
        return Err(format!("{what}: `defaults` allows at most 64 entries"));
    }

    let mut files = super::web::web_files(pkg, &d.web, &what)?;
    let mut assets = Vec::new();
    if let Some(icon) = &d.icon {
        if icon.ends_with(".svg") {
            let path = PathBuf::from(icon);
            let svg = super::icons::read_icon(pkg, &path, super::icons::MAX_SVG)?;
            files.push(path);
            assets.push((format!("runConfigIcon/{}", d.id), svg));
        } else if icon.trim().is_empty() || icon.len() > 128 || icon.chars().any(char::is_control) {
            return Err(format!("{what}: `icon` is 1–128 bytes without controls"));
        }
    }
    if let Some(dark) = &d.icon_dark {
        if !d.icon.as_deref().is_some_and(|i| i.ends_with(".svg")) || !dark.ends_with(".svg") {
            return Err(format!("{what}: `iconDark` requires an .svg `icon` and an .svg path"));
        }
        let path = PathBuf::from(dark);
        let svg = super::icons::read_icon(pkg, &path, super::icons::MAX_SVG)?;
        files.push(path);
        assets.push((format!("runConfigIconDark/{}", d.id), svg));
    }

    let mut out = UiDecl::new(d.id.clone(), d.label.clone(), json(&d)?);
    out.files = files;
    out.assets = assets;
    Ok(out)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CloneSourceDecl {
    id: String,
    label: String,
    /// An IDE icon name (`branch`, `git-pull`) or a package SVG (`icons/gitee.svg`),
    /// as on a view: the pane lists the service's own logo.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    /// The page that lists repositories and posts the chosen clone URL.
    /// Required: the dialog has nothing else to show for a source.
    web: String,
}

pub(super) fn clone_source(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: CloneSourceDecl = decode(CLONE_SOURCES, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{CLONE_SOURCES}"), 21)?;
    validate_item_id(&d.id, "clone source id")?;
    title(CLONE_SOURCES, &d.label)?;
    let what = format!("clone source {:?}", d.id);
    if d.icon.as_ref().is_some_and(|i| i.len() > 64) {
        return Err(format!("clone source {:?}: icon names are up to 64 bytes", d.id));
    }
    let files = super::web::web_files(pkg, &d.web, &what)?;
    // The key is namespaced with the point: a source's page is served, messaged
    // and sent view events under it, and it cannot collide with a view's id.
    let mut out = UiDecl::new(format!("{CLONE_SOURCES}/{}", d.id), d.label.clone(), json(&d)?);
    out.files = files;
    if let Some(icon) = d.icon.as_deref().filter(|i| i.ends_with(".svg")) {
        let path = std::path::PathBuf::from(icon);
        let svg = super::icons::read_icon(pkg, &path, super::icons::MAX_SVG)?;
        out.assets.push((clone_source_icon_asset(&d.id), svg));
        out.files.push(path);
    }
    Ok(out)
}

/// Asset id of a clone source's SVG icon, fetched by the workbench for the dialog.
pub fn clone_source_icon_asset(id: &str) -> String {
    format!("cloneSourceIcon/{id}")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileIconDecl {
    id: String,
    #[serde(default)]
    patterns: Vec<String>,
    icon: PathBuf,
    #[serde(default)]
    icon_dark: Option<PathBuf>,
}

/// Asset id of a file icon's SVG (`dark`: its dark-theme variant).
pub fn file_icon_asset(id: &str, dark: bool) -> String {
    format!("fileIcon/{id}/{}", if dark { "dark" } else { "light" })
}

/// `[[contributes.fileIcons]]`: an icon for the files matching `patterns` (or
/// assigned dynamically through `decorations.set-file-icon` when `patterns` is
/// omitted in API 1.8), whatever icon theme is in use (the user's own file type
/// icons still win).
pub(super) fn file_icon(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: FileIconDecl = decode(FILE_ICONS, decl)?;
    validate_item_id(&d.id, "file icon id")?;
    let what = format!("file icon {:?}", d.id);
    if d.patterns.is_empty() {
        pkg.manifest.needs_api("contributes.fileIcons without patterns", 8)?;
    } else {
        file_patterns(&d.patterns, &what)?;
    }
    let mut files = Vec::new();
    let mut assets = Vec::new();
    for (path, dark) in [(Some(&d.icon), false), (d.icon_dark.as_ref(), true)] {
        let Some(path) = path else { continue };
        let svg = super::icons::read_icon(pkg, path, super::icons::MAX_SVG)?;
        assets.push((file_icon_asset(&d.id, dark), svg));
        files.push(path.clone());
    }
    let bytes = serde_json::to_vec(&assets).map_err(|e| e.to_string())?;
    let revision = blake3::hash(&bytes).to_hex().to_string();
    let json = serde_json::json!({
        "id": d.id,
        "patterns": d.patterns,
        "dark": d.icon_dark.is_some(),
        "revision": revision,
    });
    let label = if d.patterns.is_empty() { d.id.clone() } else { d.patterns.join(", ") };
    let mut out = UiDecl::new(d.id.clone(), label, json);
    out.files = files;
    out.assets = assets;
    Ok(out)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MarkerIconDecl {
    id: String,
    icon: PathBuf,
    #[serde(default)]
    icon_dark: Option<PathBuf>,
    /// Key prefixes of document-indexer markers drawn with this icon.
    #[serde(default)]
    markers: Vec<String>,
    /// Shown above the targets of those markers.
    #[serde(default)]
    tooltip: Option<String>,
}

pub(super) fn marker_icon(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    pkg.manifest.needs_api("contributes.markerIcons", 3)?;
    let d: MarkerIconDecl = decode(MARKER_ICONS, decl)?;
    validate_item_id(&d.id, "marker icon id")?;
    if d.icon.to_string_lossy().len() > 256 {
        return Err("marker icon paths are up to 256 bytes".into());
    }
    if d.markers.len() > MAX_PATTERNS || d.markers.iter().any(|m| m.is_empty() || m.len() > 256) {
        return Err(format!(
            "marker icon {:?}: `markers` lists up to {MAX_PATTERNS} key prefixes of 1–256 bytes",
            d.id
        ));
    }
    if let Some(tooltip) = &d.tooltip {
        if d.markers.is_empty() {
            return Err(format!("marker icon {:?}: `tooltip` applies to indexed markers; set `markers`", d.id));
        }
        if tooltip.trim().is_empty() || tooltip.len() > MAX_TITLE {
            return Err(format!("marker icon {:?}: tooltips are 1–{MAX_TITLE} bytes", d.id));
        }
    }
    let mut out = UiDecl::new(
        d.id.clone(),
        d.id.clone(),
        serde_json::json!({ "id": d.id, "icon": d.icon, "markers": d.markers, "tooltip": d.tooltip }),
    );
    for (path, variant) in [(Some(&d.icon), "light"), (d.icon_dark.as_ref(), "dark")] {
        let Some(path) = path else { continue };
        let svg = super::icons::read_icon(pkg, path, super::icons::MAX_SVG)?;
        out.assets.push((format!("markerIcon/{}/{variant}", d.id), svg));
        out.files.push(path.clone());
    }
    // A changed SVG must reproject even when its declared path stays the same.
    let bytes = serde_json::to_vec(&out.assets).map_err(|e| e.to_string())?;
    out.json["revision"] = Value::String(blake3::hash(&bytes).to_hex().to_string());
    Ok(out)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileTemplateDecl {
    id: String,
    name: String,
    /// Without the dot.
    #[serde(default)]
    extension: String,
    file_name: Option<String>,
    variables: Option<Vec<FileTemplateVariable>>,
    /// The new file's content (`$NAME$`, `$END$` and the other template variables work).
    path: PathBuf,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct FileTemplateVariable {
    name: String,
    prompt: String,
}

const MAX_TEMPLATE: usize = 256 << 10;

/// `[[contributes.fileTemplates]]`: an entry of the New menu.
pub(super) fn file_template(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: FileTemplateDecl = decode(FILE_TEMPLATES, decl)?;
    validate_item_id(&d.id, "file template id")?;
    title(FILE_TEMPLATES, &d.name)?;
    let what = format!("file template {:?}", d.id);
    if d.file_name.is_some() || d.variables.is_some() {
        pkg.manifest.needs_api("contributes.fileTemplates: fileName / variables", 3)?;
    }
    if let Some(name) = &d.file_name {
        let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
        if name.is_empty()
            || name.len() > 255
            || name.trim() != name
            || name.ends_with('.')
            || matches!(name.as_str(), "." | "..")
            || name.chars().any(|c| c.is_control() || "/\\<>:\"|?*".contains(c))
            || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || ((stem.starts_with("COM") || stem.starts_with("LPT"))
                && matches!(stem.as_bytes().get(3), Some(b'1'..=b'9'))
                && stem.len() == 4)
        {
            return Err(format!("{what}: `fileName` must be a safe single file name"));
        }
    }
    let mut names = std::collections::HashSet::new();
    let variables = d.variables.unwrap_or_default();
    if variables.len() > 32 {
        return Err(format!("{what}: at most 32 variables are allowed"));
    }
    for variable in &variables {
        let name = &variable.name;
        if name.is_empty()
            || name.len() > 64
            || !name
                .bytes()
                .enumerate()
                .all(|(i, c)| c.is_ascii_alphabetic() || c == b'_' || i > 0 && c.is_ascii_digit())
            || matches!(
                name.as_str(),
                "NAME"
                    | "FILE_NAME"
                    | "PACKAGE"
                    | "PACKAGE_NAME"
                    | "PROJECT_NAME"
                    | "USER"
                    | "DATE"
                    | "TIME"
                    | "YEAR"
                    | "END"
            )
            || !names.insert(name)
        {
            return Err(format!("{what}: invalid, reserved or duplicate variable name {name:?}"));
        }
        title("file template variable prompt", &variable.prompt)?;
    }
    let ext = d.extension.trim_start_matches('.');
    if (ext.is_empty() && d.file_name.is_none())
        || ext.len() > 32
        || !ext.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return Err(format!("{what}: `extension` is a file extension like \"md\" ({:?})", d.extension));
    }
    let body = pkg.read_text(&d.path)?;
    if body.len() > MAX_TEMPLATE {
        return Err(format!("{what}: {} is larger than {} KiB", d.path.display(), MAX_TEMPLATE >> 10));
    }
    let json = serde_json::json!({ "id": d.id, "name": d.name, "extension": ext, "body": body, "fileName": d.file_name, "variables": variables });
    let mut out = UiDecl::new(d.id.clone(), d.name.clone(), json);
    out.files = vec![d.path.clone()];
    Ok(out)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CommitCheckDecl {
    id: String,
    title: String,
}

/// `[[contributes.commitChecks]]`: a before-commit check run by the plugin's
/// `commit-checker` export, listed in Commit Options.
pub(super) fn commit_check(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: CommitCheckDecl = decode(COMMIT_CHECKS, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{COMMIT_CHECKS}"), 3)?;
    validate_item_id(&d.id, "commit check id")?;
    title(COMMIT_CHECKS, &d.title)?;
    if pkg.manifest.wasm.is_none() {
        return Err(format!("contributes.{COMMIT_CHECKS}: needs `wasm` (the checks run in the plugin's code)"));
    }
    if !pkg.manifest.capabilities.all().any(|c| *c == ide_extension::Capability::VcsRead) {
        return Err(format!("contributes.{COMMIT_CHECKS}: needs the `vcs.read` capability (checks read the commit)"));
    }
    Ok(UiDecl::new(d.id.clone(), d.title.clone(), json(&d)?))
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RunAnythingDecl {
    /// The first word of the Run Anything lines the plugin answers (`task`).
    prefix: String,
    /// The heading of its entries (default: the plugin's name).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
}

/// Whether `prefix` can start a Run Anything line: a lowercase word of letters, digits,
/// `.`, `_` or `-` that commands begin with (`task`, `just`, `make`).
pub(super) fn valid_run_anything_prefix(prefix: &str) -> bool {
    (1..=32).contains(&prefix.len())
        && prefix.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && prefix.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

/// `[[contributes.runAnything]]` (API 1.18): Run Anything lines starting with `prefix`
/// are suggested and run by the plugin's `run-anything-provider` export.
pub(super) fn run_anything(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: RunAnythingDecl = decode(RUN_ANYTHING, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{RUN_ANYTHING}"), 18)?;
    if !valid_run_anything_prefix(&d.prefix) {
        return Err(format!(
            "contributes.{RUN_ANYTHING}: `prefix` {:?} is one lowercase word (letters, digits, `.`, `_`, `-`; at most 32)",
            d.prefix
        ));
    }
    if let Some(t) = &d.title {
        title(RUN_ANYTHING, t)?;
    }
    if pkg.manifest.wasm.is_none() {
        return Err(format!("contributes.{RUN_ANYTHING}: needs `wasm` (its lines run in the plugin's code)"));
    }
    Ok(UiDecl::new(d.prefix.clone(), d.title.clone().unwrap_or_default(), json(&d)?))
}

/// A command a language server's code lens, code action or inlay hint carries and
/// leaves to the client, and the plugin command that runs it.
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ServerCommandDecl {
    /// The server's name in its language definition.
    pub(super) server: String,
    pub(super) command: String,
    /// The plugin's command (`[[contributes.commands]]`); it gets the arguments as JSON.
    pub(super) run: String,
}

/// `[[contributes.serverCommands]]` (API 1.9): routes a command no server executes
/// itself to the plugin's own command.
pub(super) fn server_command(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: ServerCommandDecl = decode(SERVER_COMMANDS, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{SERVER_COMMANDS}"), 9)?;
    if d.command.is_empty() || d.command.len() > 256 {
        return Err(format!("contributes.{SERVER_COMMANDS}: command names are 1–256 bytes"));
    }
    declared_command(pkg, SERVER_COMMANDS, &d.run)?;
    let grant: ide_extension::Capability =
        format!("lsp:{}", d.server).parse().map_err(|e| format!("contributes.{SERVER_COMMANDS}: {e}"))?;
    if !pkg.manifest.capabilities.all().any(|c| *c == grant) {
        return Err(format!(
            "contributes.{SERVER_COMMANDS}: needs the `{grant}` capability (the command comes from that server)"
        ));
    }
    Ok(UiDecl::new(format!("{}:{}", d.server, d.command), d.command.clone(), json(&d)?))
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct MergeEditorDecl {
    /// The plugin's command (`[[contributes.commands]]`); it gets the conflicted file's
    /// absolute path as its argument and as the invocation's selected path.
    command: String,
    /// Evaluated with the conflicted file as the resource; false opens the built-in editor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
}

/// `[[contributes.mergeEditor]]` (API 1.26): a merge editor offered in Settings › Version
/// Control. Only the user's choice there makes the IDE open it; one per plugin.
pub(super) fn merge_editor(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: MergeEditorDecl = decode(MERGE_EDITOR, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{MERGE_EDITOR}"), 26)?;
    if pkg.manifest.declarations(MERGE_EDITOR).len() > 1 {
        return Err(format!("contributes.{MERGE_EDITOR}: a plugin declares one merge editor"));
    }
    if pkg.manifest.wasm.is_none() {
        return Err(format!("contributes.{MERGE_EDITOR}: needs `wasm` (the command runs in the plugin's code)"));
    }
    declared_command(pkg, MERGE_EDITOR, &d.command)?;
    if let Some(when) = &d.when {
        validate_when(when).map_err(|e| format!("contributes.{MERGE_EDITOR}: {e}"))?;
    }
    Ok(UiDecl::new(d.command.clone(), d.command.clone(), json(&d)?))
}

const MAX_URL_HANDLERS: usize = 16;
const MAX_URL_HANDLER_HOSTS: usize = 32;
const MAX_URL_HANDLER_PREFIXES: usize = 32;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UrlHandlerDecl {
    /// Hostnames or leading-subdomain wildcards (`"slack.com"`, `"*.slack.com"`).
    hosts: Vec<String>,
    /// Optional URL path prefixes starting with `'/'` (`"/archives/"`, `"/docs/"`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    path_prefixes: Vec<String>,
    /// The plugin's command (`[[contributes.commands]]`); receives the clicked URL as its argument.
    command: String,
    /// Optional context-key guard evaluated before invoking `command`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    when: Option<String>,
}

fn valid_url_handler_path_prefix(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > 256 {
        return Err(format!("pathPrefix {raw:?} must be 1–256 bytes"));
    }
    if !raw.starts_with('/') {
        return Err(format!("pathPrefix {raw:?} must start with '/'"));
    }
    if raw.bytes().any(|b| b.is_ascii_whitespace() || b.is_ascii_control() || b == b'?' || b == b'#') {
        return Err(format!("pathPrefix {raw:?} must not contain whitespace, '?' or '#'"));
    }
    Ok(raw.to_owned())
}

/// `[[contributes.urlHandlers]]` (API 1.26): routes clicks on matching `http:`/`https:` URLs to
/// one of the plugin's commands instead of launching the external browser. Returning `"unhandled"`
/// (or failing) falls back to the browser.
pub(super) fn url_handler(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let mut d: UrlHandlerDecl = decode(URL_HANDLERS, decl)?;
    pkg.manifest.needs_api(&format!("contributes.{URL_HANDLERS}"), 26)?;
    if pkg.manifest.declarations(URL_HANDLERS).len() > MAX_URL_HANDLERS {
        return Err(format!("contributes.{URL_HANDLERS}: at most {MAX_URL_HANDLERS} URL handlers per plugin"));
    }
    if pkg.manifest.wasm.is_none() {
        return Err(format!("contributes.{URL_HANDLERS}: needs `wasm` (the command runs in the plugin's code)"));
    }
    if d.hosts.is_empty() || d.hosts.len() > MAX_URL_HANDLER_HOSTS {
        return Err(format!("contributes.{URL_HANDLERS}: expected 1–{MAX_URL_HANDLER_HOSTS} hosts"));
    }
    if d.path_prefixes.len() > MAX_URL_HANDLER_PREFIXES {
        return Err(format!("contributes.{URL_HANDLERS}: at most {MAX_URL_HANDLER_PREFIXES} pathPrefixes"));
    }
    let mut normalized_hosts = Vec::with_capacity(d.hosts.len());
    let mut seen_hosts = BTreeSet::new();
    for raw in &d.hosts {
        let host = valid_url_handler_host(raw).map_err(|e| format!("contributes.{URL_HANDLERS}: {e}"))?;
        if seen_hosts.insert(host.clone()) {
            normalized_hosts.push(host);
        }
    }
    d.hosts = normalized_hosts;
    let mut normalized_prefixes = Vec::with_capacity(d.path_prefixes.len());
    let mut seen_prefixes = BTreeSet::new();
    for raw in &d.path_prefixes {
        let p = valid_url_handler_path_prefix(raw).map_err(|e| format!("contributes.{URL_HANDLERS}: {e}"))?;
        if seen_prefixes.insert(p.clone()) {
            normalized_prefixes.push(p);
        }
    }
    d.path_prefixes = normalized_prefixes;
    declared_command(pkg, URL_HANDLERS, &d.command)?;
    if let Some(when) = &d.when {
        validate_when(when).map_err(|e| format!("contributes.{URL_HANDLERS}: {e}"))?;
    }
    let label = d.hosts.join(", ");
    let key = format!("{}:{}:{}", d.command, d.hosts.join(","), d.path_prefixes.join(","));
    let mut out = UiDecl::new(key, label, json(&d)?);
    out.capabilities = d.hosts.iter().cloned().map(Capability::UrlHandle).collect();
    Ok(out)
}

const MAX_CATALOG_ENTRIES: usize = 20_000;

pub fn locale_asset(tag: &str) -> String {
    format!("locale/{tag}")
}

fn locale_tag_ok(tag: &str) -> bool {
    let mut parts = tag.split('-');
    let language = parts.next().unwrap_or_default();
    (2..=3).contains(&language.len())
        && language.chars().all(|c| c.is_ascii_alphabetic())
        && parts.all(|p| (1..=8).contains(&p.len()) && p.chars().all(|c| c.is_ascii_alphanumeric()))
}

/// `locales/<tag>.json`: English source text → translation, for the plugin's own strings.
pub(super) fn locales(pkg: &Package, _decl: toml::Value) -> Result<UiDecl, String> {
    let dir = Path::new(LOCALES_DIR);
    let mut names: Vec<String> = std::fs::read_dir(pkg.dir.join(dir))
        .map_err(|e| format!("{LOCALES_DIR}: {e}"))?
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| name.ends_with(".json"))
        .collect();
    names.sort();
    let mut tags = Vec::new();
    let mut files = Vec::new();
    let mut assets = Vec::new();
    for name in names {
        let tag = name.trim_end_matches(".json");
        if !locale_tag_ok(tag) {
            return Err(format!("{LOCALES_DIR}/{name}: the file name must be a language tag such as fr or zh-CN"));
        }
        let file = dir.join(&name);
        let text = pkg.read_text(&file)?;
        let catalog: BTreeMap<String, Value> = serde_json::from_str(&text)
            .map_err(|e| format!("{}: not a JSON object of strings ({e})", file.display()))?;
        if catalog.len() > MAX_CATALOG_ENTRIES {
            return Err(format!("{}: more than {MAX_CATALOG_ENTRIES} entries", file.display()));
        }
        if let Some((key, _)) = catalog.iter().find(|(_, v)| !v.is_string()) {
            return Err(format!("{}: the value of {key:?} is not a string", file.display()));
        }
        assets.push((locale_asset(tag), text));
        tags.push(tag.to_owned());
        files.push(file);
    }
    let mut out = UiDecl::new("locales", tags.join(", "), serde_json::json!({ "tags": tags }));
    out.files = files;
    out.assets = assets;
    Ok(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn editor_preview_requires_a_native_review() {
        let dir = tempfile::tempdir().unwrap();
        let declare = |api: &str, fields: &str| {
            let source = format!(
                "id='test.review'\nname='Review'\nversion='1.0.0'\nengines.openidea='{api}'\nwasm='plugin.wasm'"
            );
            let pkg = Package::new(ide_extension::Manifest::parse(&source).unwrap(), dir.path().into());
            view(&pkg, toml::from_str(&format!("id='changes'\ntitle='Changes'\n{fields}")).unwrap())
        };
        let enabled = "review = true\nreviewInEditor = true";
        assert!(declare("^1.23", "review = true").unwrap().json.get("reviewInEditor").is_none());
        assert!(declare("^1.23", enabled).is_err_and(|e| e.contains("new in plugin API 1.24")));
        assert_eq!(declare("^1.24", enabled).unwrap().json["reviewInEditor"], true);
        assert!(declare("^1.24", "reviewInEditor = true").is_err_and(|e| e.contains("requires `review = true`")));
        assert!(
            declare("^1.24", &format!("{enabled}\ndetail = true")).is_err_and(|e| e.contains("native tool window"))
        );
    }

    #[test]
    fn modeless_dialog_requires_api_1_24_and_uses_window_chrome() {
        let dir = tempfile::tempdir().unwrap();
        let web = dir.path().join("web");
        std::fs::create_dir(&web).unwrap();
        std::fs::write(web.join("dialog.html"), "<p>Backup results</p>").unwrap();
        let source = |api| format!("id='test.dialog'\nname='Dialog'\nversion='1.0.0'\nengines.openidea='{api}'");
        let declaration = "id='result'\ntitle='Backup results'\nweb='web/dialog.html'\nwidth=480\nheight=240";
        let dialog_pkg = |api| Package::new(ide_extension::Manifest::parse(&source(api)).unwrap(), dir.path().into());
        let modeless = format!("{declaration}\nmodeless=true");

        let result = dialog(&dialog_pkg("^1.23"), toml::from_str(&modeless).unwrap());
        assert!(result.is_err_and(|error| error.contains("new in plugin API 1.24")));

        let current = dialog_pkg("^1.24");
        let plain = dialog(&current, toml::from_str(declaration).unwrap()).unwrap();
        assert!(plain.json.get("modeless").is_none());
        let non_modal = dialog(&current, toml::from_str(&modeless).unwrap()).unwrap();
        assert_eq!(non_modal.json["modeless"], true);

        let result = dialog(&current, toml::from_str(&format!("{modeless}\npopup=true")).unwrap());
        assert!(result.is_err_and(|error| error.contains("cannot be combined")));
    }

    #[test]
    fn document_session_checks_actions_and_binary_editor_ownership() {
        let source = r#"id='test.storage'
name='Storage'
version='1.0.0'
engines.openidea='^1.24'
[[contributes.customEditors]]
id='packed'
title='Packed'
binary=true
patterns=['*.packed','*.exe']"#;
        let pkg = Package::new(ide_extension::Manifest::parse(source).unwrap(), PathBuf::from("/unused"));
        let check = |extra: &str| {
            let decl = format!("loadAction='fetch'\ncloseAction='release'\n{extra}");
            document_session(&pkg, toml::from_str(&decl).unwrap())
        };
        assert!(check("").is_ok());
        let label = "label={editor='packed',suffix='.packed',setting='shortNames'}";
        assert_eq!(check(label).unwrap().json["label"]["suffix"], ".packed");
        for bad in [".other", ".*", ".a/b", ".tar.gz", ".exe"] {
            assert!(check(&label.replace(".packed", bad)).is_err());
        }
        assert!(check(&label.replace("editor='packed'", "editor='foreign'")).is_err());
        assert!(document_session(&pkg, toml::from_str("loadAction='read'\ncloseAction='read'").unwrap()).is_err());
    }

    #[test]
    fn tools_submenu_requires_a_tools_parent_and_distinct_plugin_commands() {
        let dir = tempfile::tempdir().unwrap();
        let source = r#"id='test.tools'
name='Tools'
version='1.0.0'
engines.openidea='^1.24'
[[contributes.commands]]
id='picker'
title='Choose'
[[contributes.commands]]
id='open'
title='Open'
[[contributes.menus]]
menu='tools'
command='picker'"#;
        let pkg = Package::new(ide_extension::Manifest::parse(source).unwrap(), dir.path().into());
        let check = |parent, children| {
            let decl = format!("command='{parent}'\ncommands=[{children}]");
            tools_submenu(&pkg, toml::from_str(&decl).unwrap())
        };
        assert_eq!(check("picker", "'open'").unwrap().json["commands"][0], "open");
        assert!(check("open", "'picker'").is_err());
        for list in ["", "'picker'", "'unknown'", "'open','open'"] {
            assert!(check("picker", list).is_err());
        }
    }

    #[test]
    fn git_menus_require_api21_and_accept_conditions_on_declared_commands() {
        for (api, valid) in [("^1.20", false), ("^1.21", true)] {
            let source = format!(
                "id='comparison'\nname='Comparison'\nversion='1.0.0'\nengines.openidea='{api}'\n[[contributes.commands]]\nid='compare'\ntitle='Compare'"
            );
            let pkg = Package::new(ide_extension::Manifest::parse(&source).unwrap(), PathBuf::from("/unused"));
            for location in [GIT_BRANCHES_POPUP_MENU, GIT_BRANCH_CONTEXT_MENU] {
                let decl = format!("menu='{location}'\ncommand='compare'\nwhen='projectOpen'");
                assert_eq!(menu(&pkg, toml::from_str(&decl).unwrap()).is_ok(), valid);
                assert!(menu(&pkg, toml::from_str(&format!("{decl}\nsubmenu='Nested'")).unwrap()).is_err());
            }
        }
    }

    #[test]
    fn git_log_context_menu_requires_api26_and_supports_submenu_and_when() {
        for (api, valid) in [("^1.25", false), ("^1.26", true)] {
            let source = format!(
                "id='patcher'\nname='Patcher'\nversion='1.0.0'\nengines.openidea='{api}'\n[[contributes.commands]]\nid='export'\ntitle='Export Commit'"
            );
            let pkg = Package::new(ide_extension::Manifest::parse(&source).unwrap(), PathBuf::from("/unused"));
            let plain = "menu='git.log.context'\ncommand='export'\nwhen='vcsKind == git'";
            assert_eq!(menu(&pkg, toml::from_str(plain).unwrap()).is_ok(), valid);
            let nested = format!("{plain}\nsubmenu='PatchExport'");
            assert_eq!(menu(&pkg, toml::from_str(&nested).unwrap()).is_ok(), valid);
            assert!(menu(&pkg, toml::from_str(&format!("{plain}\nsubmenu='   '")).unwrap()).is_err());
            assert!(menu(&pkg, toml::from_str("menu='git.log.context'\ncommand='undeclared'").unwrap()).is_err());
        }
    }

    #[test]
    fn changes_context_menus_require_api26_and_declared_commands() {
        for location in [CHANGES_CONTEXT_MENU, GIT_LOG_CHANGES_CONTEXT_MENU] {
            for (api, valid) in [("^1.25", false), ("^1.26", true)] {
                let source = format!(
                    "id='exporter'\nname='Exporter'\nversion='1.0.0'\nengines.openidea='{api}'\n[[contributes.commands]]\nid='export'\ntitle='Export Files'"
                );
                let pkg = Package::new(ide_extension::Manifest::parse(&source).unwrap(), PathBuf::from("/unused"));
                let decl = format!("menu='{location}'\ncommand='export'\nwhen='projectOpen'");
                assert_eq!(menu(&pkg, toml::from_str(&decl).unwrap()).is_ok(), valid, "{api}:{location}");
                assert_eq!(
                    menu(&pkg, toml::from_str(&format!("{decl}\nsubmenu='Export'")).unwrap()).is_ok(),
                    valid,
                    "{api}:{location} submenu"
                );
                assert!(
                    menu(&pkg, toml::from_str(&format!("menu='{location}'\ncommand='undeclared'")).unwrap()).is_err(),
                    "{api}:{location} undeclared"
                );
            }
        }
    }

    #[test]
    fn tool_window_menus_require_api26_and_group_only_context_entries() {
        let menus = BUILD_TOOL_MENUS.map(|location| (location, ["^1.25", "^1.26"]));
        for (location, [before, since]) in menus.into_iter().chain([(DATABASE_TOOLBAR_MENU, ["^1.27", "^1.28"])]) {
            for (api, valid) in [(before, false), (since, true)] {
                let source = format!(
                    "id='checks'\nname='Checks'\nversion='1.0.0'\nengines.openidea='{api}'\n[[contributes.commands]]\nid='check'\ntitle='Check'"
                );
                let pkg = Package::new(ide_extension::Manifest::parse(&source).unwrap(), PathBuf::from("/unused"));
                let decl = format!("menu='{location}'\ncommand='check'\nwhen=\"buildNodeKind == 'project'\"");
                let parsed = |decl: &str| menu(&pkg, toml::from_str(decl).unwrap()).is_ok();
                assert_eq!(parsed(&decl), valid, "{api}:{location}");
                let grouped = valid && location.ends_with(".context");
                assert_eq!(parsed(&format!("{decl}\nsubmenu='Checks'")), grouped, "{api}:{location} submenu");
                assert!(!parsed(&format!("menu='{location}'\ncommand='undeclared'")), "{api}:{location} undeclared");
            }
        }
    }

    #[test]
    fn database_table_menu_requires_api20_and_a_declared_command() {
        use ide_extension::{Manifest, Package};
        for (api, valid) in [("^1.19", false), ("^1.20", true)] {
            let source = format!(
                "id='schema'\nname='Schema'\nversion='1.0.0'\nengines.openidea='{api}'\n[[contributes.commands]]\nid='generate'\ntitle='Generate Mapper'"
            );
            let pkg = Package::new(Manifest::parse(&source).unwrap(), std::path::PathBuf::from("/unused"));
            let decl=toml::from_str("menu='database.table.context'\ncommand='generate'\nsubmenu='Generate'\nwhen='databaseObjectKind == table'").unwrap();
            assert_eq!(super::menu(&pkg, decl).is_ok(), valid);
            let undeclared = toml::from_str("menu='database.table.context'\ncommand='unknown'").unwrap();
            assert!(super::menu(&pkg, undeclared).is_err());
        }
    }

    #[test]
    fn database_granular_menus_require_api21() {
        use ide_extension::{Manifest, Package};
        for location in ["database.source.context", "database.schema.context", "database.column.context"] {
            for (api, valid) in [("^1.20", false), ("^1.21", true)] {
                let source = format!(
                    "id='schema'\nname='Schema'\nversion='1.0.0'\nengines.openidea='{api}'\n[[contributes.commands]]\nid='inspect'\ntitle='Inspect'"
                );
                let pkg = Package::new(Manifest::parse(&source).unwrap(), std::path::PathBuf::from("/unused"));
                let decl = toml::from_str(&format!("menu='{location}'\ncommand='inspect'")).unwrap();
                assert_eq!(super::menu(&pkg, decl).is_ok(), valid, "{api}:{location}");
            }
        }
    }
    use super::*;

    #[test]
    fn api4_menu_locations_require_api4_and_declared_commands() {
        for location in ["editor.title", "mainToolbar", "problems.context", "searchResults.context"] {
            for (api, valid) in [("^1.3", false), ("^1.4", true)] {
                let manifest=ide_extension::Manifest::parse(&format!("id='test'\nname='Test'\nversion='1.0.0'\nengines.openidea='{api}'\n[[contributes.commands]]\nid='check'\ntitle='Check'")).unwrap();
                let pkg = Package::new(manifest, std::path::PathBuf::from("/unused"));
                let decl =
                    toml::from_str(&format!("menu='{location}'\ncommand='check'\nwhen='editorLang == sql'")).unwrap();
                assert_eq!(menu(&pkg, decl).is_ok(), valid, "{api}:{location}");
                assert!(menu(&pkg, toml::from_str(&format!("menu='{location}'\ncommand='foreign'")).unwrap()).is_err());
            }
        }
    }

    #[test]
    fn services_menus_require_api_1_18() {
        for location in SERVICES_MENUS {
            for (api, valid) in [("^1.17", false), ("^1.18", true)] {
                let manifest = ide_extension::Manifest::parse(&format!("id='test'\nname='Test'\nversion='1.0.0'\nengines.openidea='{api}'\n[[contributes.commands]]\nid='reload'\ntitle='Reload'")).unwrap();
                let pkg = Package::new(manifest, std::path::PathBuf::from("/unused"));
                let decl = toml::from_str(&format!(
                    "menu='{location}'\ncommand='reload'\nwhen=\"serviceKind == 'spring-boot' && serviceRunning\""
                ))
                .unwrap();
                assert_eq!(menu(&pkg, decl).is_ok(), valid, "{api}:{location}");
            }
        }
        let manifest = ide_extension::Manifest::parse("id='test'\nname='Test'\nversion='1.0.0'\nengines.openidea='^1.18'\n[[contributes.commands]]\nid='reload'\ntitle='Reload'").unwrap();
        let pkg = Package::new(manifest, std::path::PathBuf::from("/unused"));
        let grouped = toml::from_str("menu='services.context'\ncommand='reload'\nsubmenu='Hot Reload'").unwrap();
        assert!(menu(&pkg, grouped).is_ok());
        let toolbar = toml::from_str("menu='services.toolbar'\ncommand='reload'\nsubmenu='Hot Reload'").unwrap();
        assert!(menu(&pkg, toolbar).unwrap_err().contains("only for context menus"));
    }

    #[test]
    fn open_in_menu_requires_api_1_19_and_takes_no_submenu() {
        let pkg = |api: &str| {
            let manifest = ide_extension::Manifest::parse(&format!(
                "id='test'\nname='Test'\nversion='1.0.0'\nengines.openidea='{api}'\n[[contributes.commands]]\nid='show'\ntitle='Show'"
            ))
            .unwrap();
            Package::new(manifest, std::path::PathBuf::from("/unused"))
        };
        let decl = || toml::from_str("menu='openIn'\ncommand='show'\nwhen='editorLang == xml'").unwrap();
        assert!(menu(&pkg("^1.18"), decl()).unwrap_err().contains("1.19"));
        assert!(menu(&pkg("^1.19"), decl()).is_ok());
        let grouped = toml::from_str("menu='openIn'\ncommand='show'\nsubmenu='BPMN'").unwrap();
        assert!(menu(&pkg("^1.19"), grouped).unwrap_err().contains("only for context menus"));
    }

    #[test]
    fn markdown_code_block_menu_requires_api_1_28_and_editor_read_and_takes_no_submenu_or_view() {
        let pkg_with = |api: &str, capabilities: &str| {
            let manifest = ide_extension::Manifest::parse(&format!(
                "id='mermaid'\nname='Mermaid'\nversion='1.0.0'\nengines.openidea='{api}'\n[capabilities]\nrequired=[{capabilities}]\n[[contributes.commands]]\nid='edit'\ntitle='Edit diagram'"
            ))
            .unwrap();
            Package::new(manifest, std::path::PathBuf::from("/unused"))
        };
        let pkg = |api: &str| pkg_with(api, "'editor.read'");
        let decl = || {
            toml::from_str(
                "menu='markdown.codeBlock'\ncommand='edit'\nwhen=\"markdownCodeBlockLang == 'mermaid' && !markdownCodeBlockReadOnly\"",
            )
            .unwrap()
        };
        assert!(menu(&pkg("^1.27"), decl()).unwrap_err().contains("1.28"));
        assert!(menu(&pkg("^1.28"), decl()).is_ok());
        assert!(menu(&pkg_with("^1.28", ""), decl()).unwrap_err().contains("editor.read"));
        let primary = toml::from_str(
            "menu='markdown.codeBlock'\ncommand='edit'\nprimary=true\nwhen=\"markdownCodeBlockLang == 'mermaid'\"",
        )
        .unwrap();
        assert!(menu(&pkg("^1.28"), primary).is_ok());
        let primary_elsewhere = toml::from_str("menu='editor.title'\ncommand='edit'\nprimary=true").unwrap();
        assert!(menu(&pkg("^1.28"), primary_elsewhere).unwrap_err().contains("markdown.codeBlock"));
        let grouped = toml::from_str("menu='markdown.codeBlock'\ncommand='edit'\nsubmenu='Diagrams'").unwrap();
        assert!(menu(&pkg("^1.28"), grouped).unwrap_err().contains("only for context menus"));
        let with_view = toml::from_str("menu='markdown.codeBlock'\ncommand='edit'\nview='preview'").unwrap();
        assert!(menu(&pkg("^1.28"), with_view).is_err());
        let undeclared = toml::from_str("menu='markdown.codeBlock'\ncommand='missing'").unwrap();
        assert!(menu(&pkg("^1.28"), undeclared).is_err());
    }

    #[test]
    fn escape_bindings_need_api_1_10_and_a_when_clause() {
        let pkg = |api: &str| {
            let manifest = ide_extension::Manifest::parse(&format!(
                "id='test'\nname='Test'\nversion='1.0.0'\nengines.openidea='{api}'\n[[contributes.commands]]\nid='clear'\ntitle='Clear'"
            ))
            .unwrap();
            Package::new(manifest, std::path::PathBuf::from("/unused"))
        };
        let check = |api: &str, decl: &str| keymap(&pkg(api), toml::from_str(decl).unwrap());
        let escape = "command='clear'\nkey='Escape'\nwhen='plugin.test.active'";
        let ok = check("^1.10", escape).unwrap();
        assert_eq!(ok.json["when"], "plugin.test.active");
        assert!(check("^1.10", &format!("{escape}\nmac='Escape'")).is_ok());
        for (api, decl, error) in [
            ("^1.9", escape, "1.10"),
            ("^1.10", "command='clear'\nkey='Escape'", "when"),
            ("^1.10", "command='clear'\nkey='Escape'\nwhen='a &&'", "when"),
            ("^1.10", &format!("{escape}\nmac='Meta+K'") as &str, "every platform"),
            ("^1.10", "command='clear'\nkey='Ctrl+K'\nmac='Escape'\nwhen='x'", "every platform"),
            ("^1.10", "command='clear'\nkey='Ctrl+K'\nwhen='x'", "only for an Escape"),
            ("^1.10", "command='clear'\nkey='Enter'", "needs Ctrl"),
            ("^1.10", "command='clear'\nkey='Shift+Escape'", "needs Ctrl"),
        ] {
            let err = check(api, decl).unwrap_err();
            assert!(err.contains(error), "{api} {decl}\n→ {err}");
        }
        // Other bindings are unchanged.
        assert!(check("^1.9", "command='clear'\nkey='Ctrl+Alt+C'").is_ok());
    }

    #[test]
    fn bindings_need_a_modifier() {
        for ok in ["Ctrl+Alt+C", "Meta+Shift+K", "F5", "Shift+F6", "Meta+K Meta+C", "Alt+Enter"] {
            assert!(validate_binding(ok).is_ok(), "{ok}");
        }
        for bad in ["C", "Shift+C", "Hyper+C", "Ctrl+Ctrl+C", "Ctrl+é", "Ctrl+A B C", ""] {
            assert!(validate_binding(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn settings_schemas_are_typed() {
        let s = parse_settings_schema(
            r#"{"properties": {
                "context": {"type": "string", "title": "Context", "default": ""},
                "watch": {"type": "boolean", "default": true},
                "mode": {"type": "string", "enum": ["a", "b"], "default": "b"},
                "limit": {"type": "integer", "default": 100}
            }}"#,
        )
        .unwrap();
        assert_eq!(s.len(), 4);
        assert!(s.iter().find(|x| x.key == "mode").unwrap().accepts(&Value::from("a")));
        assert!(!s.iter().find(|x| x.key == "mode").unwrap().accepts(&Value::from("c")));
        assert!(parse_settings_schema(r#"{"properties": {"x": {"type": "string", "default": 3}}}"#).is_err());
        assert!(parse_settings_schema(r#"{"properties": {"x": {"type": "object"}}}"#).is_err());
    }

    #[test]
    fn collections_validate_every_cell_and_keep_schema_order() {
        let schema =
            parse_settings_schema(include_str!("../../../ide-plugin/tests/fixtures/settings-pages/llm.json")).unwrap();
        let profiles = &schema[0];
        let item = profiles.items.as_ref().unwrap();
        assert_eq!(
            item.properties.iter().map(|p| p.key.as_str()).collect::<Vec<_>>(),
            ["name", "provider", "baseUrl", "model", "enabled", "temperature", "limit"]
        );
        assert!(profiles.accepts(&serde_json::json!([item.default])));
        for (field, value) in [
            ("provider", Value::from("unknown")),
            ("enabled", Value::from("true")),
            ("limit", Value::from(1.5)),
            ("model", Value::Null),
        ] {
            let mut row = item.default.clone();
            row[field] = value;
            assert!(!profiles.accepts(&serde_json::json!([row])), "{field}");
        }
        assert!(!profiles.accepts(&serde_json::json!([{}])));
        for items in [
            r#"{"type":"number"}"#,
            r#"{"type":"array","items":{"type":"string"}}"#,
            r#"{"type":"object","properties":{}}"#,
            r#"{"type":"object","properties":{"nested":{"type":"object"}}}"#,
        ] {
            assert!(
                parse_settings_schema(&format!(r#"{{"properties":{{"x":{{"type":"array","items":{items}}}}}}}"#))
                    .is_err()
            );
        }
        let lists = parse_settings_schema(
            r#"{"properties":{"z":{"type":"array","items":{"type":"string"}},"a":{"type":"boolean"}}}"#,
        )
        .unwrap();
        assert_eq!(lists[0].key, "z");
        assert!(lists[0].accepts(&serde_json::json!(["feat", "fix"])));
        assert!(!lists[0].accepts(&serde_json::json!([1])));
    }

    #[test]
    fn schema_order_is_local_and_duplicate_fields_are_rejected() {
        let raw = r#"{"properties":{"z":{"type":"string"},"a":{"type":"boolean"}}}"#;
        let fields = parse_settings_schema(raw).unwrap();
        assert_eq!(fields.iter().map(|p| p.key.as_str()).collect::<Vec<_>>(), ["z", "a"]);
        let ordinary: Value = serde_json::from_str(raw).unwrap();
        assert_eq!(ordinary["properties"].as_object().unwrap().keys().collect::<Vec<_>>(), ["a", "z"]);
        for raw in [
            r#"{"properties":{"x":{"type":"string"},"x":{"type":"boolean"}}}"#,
            r#"{"properties":{"rows":{"type":"array","items":{"type":"object","properties":{"x":{"type":"string"},"x":{"type":"boolean"}}}}}}"#,
        ] {
            assert!(parse_settings_schema(raw).unwrap_err().contains("duplicate setting key"));
        }
    }

    fn check_settings_fixture(name: &str, source: &str) -> Result<UiDecl, String> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures").join(name);
        let manifest = ide_extension::Manifest::parse(source)?;
        let decl = manifest.declarations(SETTINGS).into_iter().next().unwrap();
        settings(&Package::new(manifest, root), decl)
    }

    #[test]
    fn settings_pages_validate_manifest_files_commands_and_api() {
        let full = include_str!("../../../ide-plugin/tests/fixtures/settings-pages/plugin.toml");
        let check = |s: &str| check_settings_fixture("settings-pages", s);
        check(full).unwrap();
        // Pages need API 1.3: without the fixture's 1.19 `[capabilities]`, that is the gate.
        let (start, end) = (full.find("[capabilities]").unwrap(), full.find("[[contributes.commands]]").unwrap());
        let source = format!("{}{}", &full[..start], &full[end..]).replace("^1.19", "^1.3");
        let valid = check(&source).unwrap();
        assert_eq!(valid.json["pages"].as_array().unwrap().len(), 2);
        assert_eq!(valid.json["properties"].as_array().unwrap().len(), 3);
        assert_eq!(valid.files.len(), 2);
        assert_eq!(valid.json["pages"][1]["actions"][0], serde_json::json!({"title":"Test","command":"test"}));
        assert!(valid.json.get("actions").is_none());
        let keyed = format!("{source}\nkey = \"profiles\"\n");
        let current = keyed.replace("^1.3", "^1.28");
        assert_eq!(check(&current).unwrap().json["pages"][1]["actions"][0]["key"], "profiles");
        for bad in [
            keyed,
            current.replace("key = \"profiles\"", "key = \"types\""),
            format!("{current}\n[[contributes.settings.actions]]\ntitle = \"Test\"\ncommand = \"test\""),
            source.replace("^1.3", "^1.2"),
            source.replace(r#"id = "llm""#, r#"id = "templates""#),
            source.replace(r#"command = "test""#, r#"command = "missing""#),
            source.replace("llm.json", "missing.json"),
            source.replace("llm.json", "../outside.json"),
            source.replace("llm.json", "templates.json"),
            source.replace(r#"id = "llm""#, r#"id = "llm.child""#),
        ] {
            assert!(check(&bad).is_err(), "{bad}");
        }
        let old = source.split("[contributes.settings]").next().unwrap().replace("^1.3", "^1.0");
        let old = format!("{old}\n[contributes.settings]\nschema = \"legacy.json\"\n");
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("legacy.json"), r#"{"properties":{"enabled":{"type":"boolean"}}}"#).unwrap();
        let manifest = ide_extension::Manifest::parse(&old).unwrap();
        let decl = manifest.declarations(SETTINGS).into_iter().next().unwrap();
        assert!(settings(&Package::new(manifest, dir.path().to_path_buf()), decl).is_ok());
        for field in [r#"{"type":"string","group":"Provider"}"#, r#"{"type":"array","items":{"type":"string"}}"#] {
            std::fs::write(dir.path().join("legacy.json"), format!(r#"{{"properties":{{"x":{field}}}}}"#)).unwrap();
            for (api, valid) in [("^1.0", false), ("^1.2", false), ("^1.3", true)] {
                let manifest = ide_extension::Manifest::parse(&old.replace("^1.0", api)).unwrap();
                let decl = manifest.declarations(SETTINGS).into_iter().next().unwrap();
                assert_eq!(settings(&Package::new(manifest, dir.path().to_path_buf()), decl).is_ok(), valid);
            }
        }
    }

    #[test]
    fn settings_actions_validate_single_schema_and_require_api_1_28() {
        let source = include_str!("../../../ide-plugin/tests/fixtures/mcp-visibility/plugin.toml");
        let check = |s: &str| check_settings_fixture("mcp-visibility", s);
        let action = "[[contributes.settings.actions]]\ntitle = \"Toggle\"\ncommand = \"toggle\"\n";
        let decl = check(&format!("{source}\n{action}")).unwrap();
        assert_eq!(decl.json["pages"], serde_json::json!([]));
        assert_eq!(
            decl.json["actions"],
            serde_json::json!([
                {"title":"Toggle MCP tools", "command":"toggle", "key":"mode"},
                {"title":"Toggle", "command":"toggle"}
            ])
        );
        let footer = source.replace("key = \"mode\"", "");
        for bad in [
            footer.replace("^1.28", "^1.27"),
            source.replace("key = \"mode\"", "key = \"missing\""),
            source.replace("command = \"toggle\"", "command = \"missing\""),
            source.replacen("title = \"Toggle MCP tools\"", "title = \"\"", 1),
            format!("{source}\n{}", action.repeat(32)),
        ] {
            assert!(check(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn settings_group_validates_values_and_requires_api_1_26() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("settings.json"), r#"{"properties":{"path":{"type":"string","default":""}}}"#)
            .unwrap();
        let check = |engine: &str, group_line: &str| {
            let source = format!(
                r#"
id = "acme.perl"
name = "Perl"
version = "0.1.0"
engines.openidea = "{engine}"

[contributes.settings]
title = "Perl"
{group_line}
schema = "settings.json"
"#
            );
            let manifest = ide_extension::Manifest::parse(&source)?;
            let decl = manifest.declarations(SETTINGS).into_iter().next().unwrap();
            settings(&Package::new(manifest, dir.path().to_path_buf()), decl)
        };

        // Omitted group keeps the legacy shape on older and current API versions.
        for engine in ["^1.0", "^1.25", "^1.26"] {
            let out = check(engine, "").unwrap();
            assert!(out.json.get("group").is_none(), "{engine}: {}", out.json);
        }

        // Valid groups on API 1.26: "languages" and "tools" project; "plugins" normalizes to default.
        assert_eq!(check("^1.26", r#"group = "languages""#).unwrap().json["group"], "languages");
        assert_eq!(check("^1.26", r#"group = "tools""#).unwrap().json["group"], "tools");
        assert!(check("^1.26", r#"group = "plugins""#).unwrap().json.get("group").is_none());

        // Multi-page settings carry `group` as well.
        let multi = r#"
id = "acme.perl"
name = "Perl"
version = "0.1.0"
engines.openidea = "^1.26"

[contributes.settings]
title = "Perl"
group = "languages"

[[contributes.settings.pages]]
id = "general"
title = "General"
schema = "settings.json"
"#;
        let manifest = ide_extension::Manifest::parse(multi).unwrap();
        let decl = manifest.declarations(SETTINGS).into_iter().next().unwrap();
        let out = settings(&Package::new(manifest, dir.path().to_path_buf()), decl).unwrap();
        assert_eq!(out.json["group"], "languages");
        assert_eq!(out.json["pages"].as_array().unwrap().len(), 1);

        // Unknown group values are rejected with the allowed list.
        for bad in [r#"group = "editor""#, r#"group = "unknown""#, r#"group = """#] {
            let err = check("^1.26", bad).unwrap_err();
            assert!(err.contains("unknown group"), "{bad}: {err}");
            assert!(err.contains("plugins, languages, tools"), "{bad}: {err}");
        }

        // Any explicit `group` field requires API 1.26.
        for (engine, group_line) in [
            ("^1.0", r#"group = "languages""#),
            ("^1.25", r#"group = "languages""#),
            ("^1.25", r#"group = "tools""#),
            ("^1.25", r#"group = "plugins""#),
        ] {
            let err = check(engine, group_line).unwrap_err();
            assert!(err.contains("new in plugin API 1.26"), "{engine} {group_line}: {err}");
        }
    }

    fn one(field: &str) -> Result<SettingSchema, String> {
        parse_settings_schema(&format!(r#"{{"properties":{{"x":{field}}}}}"#)).map(|mut s| s.remove(0))
    }

    #[test]
    fn older_schemas_project_as_before() {
        let schema = r#"{"properties":{
            "n":{"type":"number"},"i":{"type":"integer","default":3},"s":{"type":"string","enum":["a","b"],"default":"b"},
            "l":{"type":"array","items":{"type":"string"}}}}"#;
        let json = serde_json::to_value(parse_settings_schema(schema).unwrap()).unwrap();
        assert_eq!(
            json,
            serde_json::json!([
                {"key":"n","type":"number","title":"n","default":0,"multiline":false},
                {"key":"i","type":"integer","title":"i","default":3,"multiline":false},
                {"key":"s","type":"string","title":"s","default":"b","options":["a","b"],"multiline":false},
                {"key":"l","type":"array","title":"l","default":[],"multiline":false,
                 "items":{"key":"item","type":"string","title":"item","default":"","multiline":false}}
            ])
        );
    }

    #[test]
    fn presentations_fit_their_setting() {
        let enumerated = |p: &str| format!(r#"{{"type":"string","enum":["a","b"],"presentation":"{p}"}}"#);
        for p in ["select", RADIO, SEGMENTED] {
            let s = one(&enumerated(p)).unwrap();
            assert_eq!((s.presentation.as_deref(), s.default.clone()), (Some(p), Value::from("a")), "{p}");
        }
        let slider = one(r#"{"type":"integer","presentation":"slider","minimum":1,"maximum":9,"step":2}"#).unwrap();
        assert_eq!(
            (slider.minimum, slider.maximum, slider.step, slider.default.clone()),
            (Some(1.0), Some(9.0), Some(2.0), Value::from(1))
        );
        let color = one(r##"{"type":"string","presentation":"color","default":"#A0b1c2"}"##).unwrap();
        assert!(color.accepts(&Value::from("#000000")));
        for bad in ["red", "#fff", "#00000g", "#0000000", ""] {
            assert!(!color.accepts(&Value::from(bad)), "{bad}");
        }
        let list = one(r#"{"type":"array","presentation":"checkbox-list","items":{"type":"string","enum":["a","b"]},"default":["b"]}"#).unwrap();
        assert!(list.accepts(&serde_json::json!(["a", "b"])));
        assert!(!list.accepts(&serde_json::json!(["a", "a"])), "a value is checked once");
        assert!(!list.accepts(&serde_json::json!(["c"])));

        for (field, error) in [
            (r#"{"type":"string","presentation":"radio"}"#, "a string setting of the page with `enum`"),
            (r#"{"type":"boolean","presentation":"segmented"}"#, "with `enum`"),
            (r#"{"type":"string","presentation":"select"}"#, "with `enum`"),
            (r#"{"type":"string","enum":["a"],"presentation":"dial"}"#, "unknown presentation \"dial\""),
            (r#"{"type":"string","enum":["a"],"presentation":3}"#, "`presentation` is one of"),
            (r#"{"type":"number","presentation":"slider"}"#, "`minimum` below `maximum`"),
            (r#"{"type":"number","presentation":"slider","minimum":0}"#, "`minimum` below `maximum`"),
            (
                r#"{"type":"number","presentation":"slider","minimum":1,"maximum":1,"default":1}"#,
                "`minimum` below `maximum`",
            ),
            (r#"{"type":"string","presentation":"slider","minimum":0,"maximum":1}"#, "`minimum` is for a number"),
            (r#"{"type":"string","presentation":"color"}"#, "default does not match"),
            (r##"{"type":"string","presentation":"color","default":"#abc"}"##, "default does not match"),
            (r##"{"type":"string","presentation":"color","enum":["#000000"]}"##, "without `enum`"),
            (r##"{"type":"string","presentation":"color","multiline":true,"default":"#000000"}"##, "`multiline`"),
            (r##"{"type":"integer","presentation":"color"}"##, "a string setting"),
            (
                r#"{"type":"array","presentation":"checkbox-list","items":{"type":"string"}}"#,
                "`items` are strings with `enum`",
            ),
            (r#"{"type":"string","enum":["a"],"presentation":"checkbox-list"}"#, "an array"),
            (r#"{"type":"array","items":{"type":"string","enum":["a"],"presentation":"radio"}}"#, "of the page"),
            (
                r#"{"type":"array","items":{"type":"object","properties":{"c":{"type":"number","presentation":"slider","minimum":0,"maximum":1}}}}"#,
                "of the page",
            ),
            (
                r#"{"type":"array","presentation":"checkbox-list","items":{"type":"string","enum":["a"]},"default":["a","a"]}"#,
                "default",
            ),
        ] {
            let err = one(field).unwrap_err();
            assert!(err.contains(error), "{field}\n→ {err}");
        }
    }

    #[test]
    fn number_bounds_limit_values_and_defaults() {
        let s = one(r#"{"type":"number","minimum":-1.5,"maximum":2.5}"#).unwrap();
        assert_eq!(s.default, Value::from(0));
        for (v, ok) in [(-1.5, true), (2.5, true), (0.25, true), (-1.6, false), (2.6, false)] {
            assert_eq!(s.accepts(&Value::from(v)), ok, "{v}");
        }
        assert_eq!(one(r#"{"type":"integer","minimum":5}"#).unwrap().default, Value::from(5));
        assert_eq!(one(r#"{"type":"number","maximum":-0.5}"#).unwrap().default, Value::from(-0.5));
        for (field, error) in [
            (r#"{"type":"integer","minimum":0.5}"#, "an integer for an integer setting"),
            (r#"{"type":"number","minimum":"1"}"#, "is a number"),
            (r#"{"type":"number","minimum":2,"maximum":1}"#, "above `maximum`"),
            (r#"{"type":"number","step":0}"#, "`step` is above 0"),
            (r#"{"type":"boolean","maximum":1}"#, "for a number or integer"),
            (r#"{"type":"integer","minimum":0,"maximum":10,"default":11}"#, "default does not match"),
        ] {
            let err = one(field).unwrap_err();
            assert!(err.contains(error), "{field}\n→ {err}");
        }
        // A table column takes bounds too.
        let table = one(r#"{"type":"array","items":{"type":"object","properties":{"t":{"type":"number","minimum":0,"maximum":2}}}}"#).unwrap();
        assert!(table.accepts(&serde_json::json!([{"t": 1}])));
        assert!(!table.accepts(&serde_json::json!([{"t": 3}])));
    }

    #[test]
    fn uri_format_marks_a_string_column() {
        let table = one(
            r#"{"type":"array","items":{"type":"object","properties":{"url":{"type":"string","format":"uri"},"user":{"type":"string"}}}}"#,
        )
        .unwrap();
        let url = table.items.as_ref().unwrap().properties.iter().find(|p| p.key == "url").unwrap();
        assert_eq!(url.format.as_deref(), Some("uri"));
        let user = table.items.as_ref().unwrap().properties.iter().find(|p| p.key == "user").unwrap();
        assert_eq!(user.format, None);
        for (field, error) in [
            (r#"{"type":"string","format":"url"}"#, "`format` is \"uri\""),
            (r#"{"type":"integer","format":"uri"}"#, "`format` is for a string setting"),
            (r#"{"type":"string","format":1}"#, "`format` is \"uri\""),
        ] {
            let err = one(field).unwrap_err();
            assert!(err.contains(error), "{field}\n→ {err}");
        }
    }

    #[test]
    fn enum_options_describe_each_enum_value_once() {
        let s = one(r#"{"type":"string","enum":["b","a"],"enumOptions":[
                {"value":"a","label":"Alpha","icon":"icons/a.svg","iconDark":"icons/a_dark.svg"},
                {"value":"b","label":"Beta","description":"The second letter"}]}"#)
        .unwrap();
        // In `enum` order, whatever the order of `enumOptions`.
        assert_eq!(s.enum_options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["Beta", "Alpha"]);
        assert_eq!(s.enum_options[0].description.as_deref(), Some("The second letter"));
        assert_eq!(s.enum_options[1].icon_dark.as_deref(), Some(Path::new("icons/a_dark.svg")));
        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(
            json["enumOptions"][1],
            serde_json::json!({"value":"a","label":"Alpha","icon":"icons/a.svg","iconDark":"icons/a_dark.svg"})
        );
        assert_eq!(json["options"], serde_json::json!(["b", "a"]));
        // The projected schema reads back (the host reads values through it).
        assert_eq!(serde_json::from_value::<SettingSchema>(json).unwrap(), s);

        let with = |options: &str| one(&format!(r#"{{"type":"string","enum":["a","b"],"enumOptions":{options}}}"#));
        for (options, error) in [
            (r#"[{"value":"a","label":"A"}]"#, "no entry for \"b\""),
            (
                r#"[{"value":"a","label":"A"},{"value":"b","label":"B"},{"value":"c","label":"C"}]"#,
                "\"c\": not a value of `enum`",
            ),
            (
                r#"[{"value":"a","label":"A"},{"value":"a","label":"A2"},{"value":"b","label":"B"}]"#,
                "describes \"a\" twice",
            ),
            (r#"[{"value":"a","label":" "},{"value":"b","label":"B"}]"#, "`label` is 1–"),
            (r#"[{"value":"a"},{"value":"b","label":"B"}]"#, "missing field `label`"),
            (r#"[{"value":"a","label":"A","tooltip":"x"},{"value":"b","label":"B"}]"#, "unknown field `tooltip`"),
            (r#"[{"value":"a","label":"A","description":""},{"value":"b","label":"B"}]"#, "`description` is 1–1024"),
            (r#"[{"value":"a","label":"A","icon":"icons/a.png"},{"value":"b","label":"B"}]"#, ".svg"),
            (
                r#"[{"value":"a","label":"A","iconDark":"icons/a.svg"},{"value":"b","label":"B"}]"#,
                "`iconDark` needs `icon`",
            ),
            (r#"{"a":"A"}"#, "`enumOptions` lists"),
        ] {
            let err = with(options).unwrap_err();
            assert!(err.contains(error), "{options}\n→ {err}");
        }
        assert!(
            one(r#"{"type":"string","enumOptions":[{"value":"a","label":"A"}]}"#)
                .unwrap_err()
                .contains("values of `enum`")
        );
        // List items and table cells take labels; icons stop at list items.
        let list = one(
            r#"{"type":"array","items":{"type":"string","enum":["a"],"enumOptions":[{"value":"a","label":"A","icon":"i.svg"}]}}"#,
        );
        assert_eq!(list.unwrap().items.unwrap().enum_options[0].label, "A");
        let column = |icon: &str| {
            one(&format!(
                r#"{{"type":"array","items":{{"type":"object","properties":{{"c":{{"type":"string","enum":["a"],"enumOptions":[{{"value":"a","label":"A"{icon}}}]}}}}}}}}"#
            ))
        };
        assert!(column("").is_ok());
        assert!(column(r#","icon":"i.svg""#).unwrap_err().contains("not table columns"));
    }

    #[test]
    fn when_names_another_setting_of_the_page() {
        let page = |when: &str| {
            parse_settings_schema(&format!(
                r#"{{"properties":{{
                    "mode":{{"type":"string","enum":["a","b"]}},"on":{{"type":"boolean"}},"n":{{"type":"integer"}},
                    "list":{{"type":"array","items":{{"type":"string"}}}},
                    "x":{{"type":"string","when":{when}}}}}}}"#
            ))
        };
        for when in [
            r#"{"key":"mode","equals":"b"}"#,
            r#"{"key":"mode","in":["a","b"]}"#,
            r#"{"key":"on","equals":true}"#,
            r#"{"key":"n","in":[1,2]}"#,
        ] {
            let x = page(when).unwrap().pop().unwrap();
            assert_eq!(serde_json::to_value(x.when).unwrap(), serde_json::from_str::<Value>(when).unwrap());
        }
        for (when, error) in [
            (r#"{"key":"missing","equals":"a"}"#, "names \"missing\", not a setting of this page"),
            (r#"{"key":"x","equals":"a"}"#, "names the setting itself"),
            (r#"{"key":"list","equals":[]}"#, "name a boolean, string or number setting"),
            (r#"{"key":"mode","equals":"c"}"#, "\"c\" is not a value of \"mode\""),
            (r#"{"key":"on","in":[true,"yes"]}"#, "\"yes\" is not a value of \"on\""),
            (r#"{"key":"mode","in":[]}"#, "`equals` or `in`"),
            (r#"{"key":"mode"}"#, "`equals` or `in`"),
            (r#"{"key":"mode","equals":"a","in":["b"]}"#, "not both"),
            (r#"{"key":"mode","is":"a"}"#, "unknown field `is`"),
            (r#""mode == a""#, "`when` is"),
        ] {
            let err = page(when).unwrap_err();
            assert!(err.contains(error), "{when}\n→ {err}");
        }
        let cycle = r#"{"properties":{
            "a":{"type":"boolean","when":{"key":"b","equals":true}},
            "b":{"type":"boolean","when":{"key":"a","equals":true}}}}"#;
        assert!(parse_settings_schema(cycle).unwrap_err().contains("cycle"));
        let chain = r#"{"properties":{
            "a":{"type":"boolean"},
            "b":{"type":"boolean","when":{"key":"a","equals":true}},
            "c":{"type":"boolean","when":{"key":"b","equals":true}}}}"#;
        assert!(parse_settings_schema(chain).is_ok());
        let nested = r#"{"type":"array","items":{"type":"string","when":{"key":"a","equals":true}}}"#;
        assert!(one(nested).unwrap_err().contains("not a list item"));
    }

    #[test]
    fn settings_controls_need_api_1_20_and_register_option_icons() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/settings-controls");
        let source = std::fs::read_to_string(root.join("plugin.toml")).unwrap().replace("\r\n", "\n");
        let check = |source: &str, dir: &Path| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(SETTINGS).into_iter().next().unwrap();
            settings(&Package::new(manifest, dir.to_path_buf()), decl)
        };
        let d = check(&source, &root).unwrap();
        let keys: Vec<_> = d.assets.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(
            keys,
            [
                "settingIcon/density/0/light",
                "settingIcon/density/0/dark",
                "settingIcon/density/1/light",
                "settingIcon/packs/0/light"
            ]
        );
        assert!(d.assets.iter().all(|(_, svg)| svg.starts_with("<svg")));
        assert!(d.files.contains(&PathBuf::from("icons/compact_dark.svg")));
        assert_eq!(d.json["iconRevision"].as_str().map(str::len), Some(64));
        let props = &d.json["properties"];
        assert_eq!(props[1]["when"], serde_json::json!({"key": "density", "equals": "custom"}));
        assert_eq!(props[4]["presentation"], "checkbox-list");
        assert_eq!(props[4]["items"]["enumOptions"][2]["description"], "Cargo and rustfmt files");
        assert_eq!(props[6]["default"], "chevron");

        let older = source.replace("^1.21", "^1.20");
        let err = check(&older, &root).unwrap_err();
        assert!(err.contains("`presentation` is new in plugin API 1.21"), "{err}");

        // Below 1.21, a schema's JSON Schema bounds stay ignored, as older IDEs ignored them.
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("settings.schema.json"),
            r#"{"properties":{"n":{"type":"integer","minimum":5,"maximum":1,"default":0}}}"#,
        )
        .unwrap();
        let legacy = check(&older.replace("^1.20", "^1.0"), dir.path()).unwrap();
        assert_eq!(
            legacy.json["properties"][0],
            serde_json::json!({"key":"n","type":"integer","title":"n","default":0,"multiline":false})
        );
        assert!(legacy.assets.is_empty() && legacy.json.get("iconRevision").is_none());
        assert!(check(&source, dir.path()).unwrap_err().contains("above `maximum`"));

        // Option icons are package SVGs, sanitised like every plugin icon.
        let copy = tempfile::tempdir().unwrap();
        std::fs::create_dir(copy.path().join("icons")).unwrap();
        for f in ["plugin.toml", "settings.schema.json"] {
            std::fs::copy(root.join(f), copy.path().join(f)).unwrap();
        }
        for f in ["compact.svg", "compact_dark.svg", "comfortable.svg"] {
            std::fs::copy(root.join("icons").join(f), copy.path().join("icons").join(f)).unwrap();
        }
        assert!(check(&source, copy.path()).unwrap_err().contains("icons/react.svg"));
        std::fs::write(copy.path().join("icons/react.svg"), "<svg><script>alert(1)</script></svg>").unwrap();
        let err = check(&source, copy.path()).unwrap_err();
        assert!(err.contains("setting \"packs\"") && err.contains("not allowed"), "{err}");
        let schema = std::fs::read_to_string(root.join("settings.schema.json")).unwrap();
        std::fs::write(copy.path().join("settings.schema.json"), schema.replace("icons/react.svg", "../react.svg"))
            .unwrap();
        assert!(check(&source, copy.path()).is_err());
    }

    #[test]
    fn editor_panels_validate_api_width_when_capability_and_page() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/editor-panel");
        // A Windows checkout may have CRLF line ends; the edits below match on `\n`.
        let source = std::fs::read_to_string(root.join("plugin.toml")).unwrap().replace("\r\n", "\n");
        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(EDITOR_PANELS).into_iter().next().unwrap();
            editor_panel(&Package::new(manifest, root.clone()), decl)
        };
        let valid = check(&source).unwrap();
        assert_eq!(valid.key, "minimap");
        assert_eq!(valid.json, serde_json::json!({ "id": "minimap", "web": "web/index.html", "width": 110 }));
        assert_eq!(valid.files, [PathBuf::from("web/index.html")]);
        let when = source.replace("width = 110", "width = 110\nwhen = \"plugin.editor-panel.enabled\"");
        assert_eq!(check(&when).unwrap().json["when"], "plugin.editor-panel.enabled");
        for width in ["40", "400"] {
            assert!(check(&source.replace("width = 110", &format!("width = {width}"))).is_ok(), "{width}");
        }
        for (bad, error) in [
            (source.replace("^1.9", "^1.8"), "1.9"),
            (source.replace("width = 110", "width = 39"), "40–400"),
            (source.replace("width = 110", "width = 401"), "40–400"),
            (source.replace("width = 110", "width = -1"), "u32"),
            (source.replace("width = 110\n", ""), "width"),
            (source.replace("width = 110", "width = 110\nwhen = \"a &&\""), "when"),
            (source.replace("width = 110", "width = 110\nside = \"left\""), "side"),
            (source.replace(r#"required = ["editor.read"]"#, "required = []"), "editor.read"),
            (source.replace("web/index.html", "index.html"), "directory of its own"),
            (source.replace("web/index.html", "web/missing.html"), "no such file"),
            (source.replace("web/index.html", "../web/index.html"), "web"),
            (source.replace(r#"id = "minimap""#, r#"id = "Mini Map""#), "id"),
        ] {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(error), "{bad}\n→ {err}");
        }
        // Declared as optional, the capability is still shown at install.
        let optional = source.replace("required = [", "optional = [");
        assert!(check(&optional).is_ok());
    }

    #[test]
    fn binary_custom_editor_requires_api_1_16() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("web")).unwrap();
        std::fs::write(dir.path().join("web/view.html"), "").unwrap();
        let check = |engine: &str, binary: &str| {
            let source = format!(
                r#"id = "p"
name = "P"
version = "1.0.0"
engines.openidea = "{engine}"
[[contributes.customEditors]]
id = "data"
title = "Data"
patterns = ["*.bin"]
web = "web/view.html"
{binary}
"#
            );
            let manifest = ide_extension::Manifest::parse(&source)?;
            let decl = manifest.declarations(CUSTOM_EDITORS).into_iter().next().unwrap();
            custom_editor(&Package::new(manifest, dir.path().to_path_buf()), decl)
        };
        for value in [true, false] {
            let field = format!("binary = {value}");
            assert_eq!(check("^1.16", &field).unwrap().json["binary"], value);
            assert_eq!(
                check("^1.15", &field).unwrap_err(),
                r#"contributes.customEditors.binary is new in plugin API 1.16: set engines.openidea to "^1.16""#
            );
        }
        assert!(check("^1.15", "").unwrap().json.get("binary").is_none());
    }

    #[test]
    fn wildcard_frame_ports_are_only_for_exact_http_loopback_hosts() {
        for origin in ["http://localhost:*", "http://127.0.0.1:*"] {
            assert_eq!(frame_origin(origin).as_deref(), Ok(origin));
        }
        for origin in [
            "https://example.com:*",
            "https://localhost:*",
            "http://127.0.0.2:*",
            "http://*.localhost:*",
            "http://localhost.example.com:*",
            "http://localhost:*/path",
        ] {
            assert!(frame_origin(origin).is_err(), "{origin}");
        }
    }

    #[test]
    fn web_pages_declare_frames_their_net_capabilities_cover() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("web")).unwrap();
        std::fs::write(dir.path().join("web/index.html"), "<iframe></iframe>").unwrap();
        let header = "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.16\"\nwasm = \"p.wasm\"\n\
            [capabilities]\nrequired = [\"editor.read\", \"net:example.com\", \"net:*.games.test\", \"net:localhost\"]\n";
        let check = |point: &str, body: &str, header: &str| {
            let manifest = ide_extension::Manifest::parse(&format!("{header}[[contributes.{point}]]\n{body}"))?;
            let decl = manifest.declarations(point).into_iter().next().unwrap();
            let pkg = Package::new(manifest, dir.path().to_path_buf());
            match point {
                VIEWS => view(&pkg, decl),
                CUSTOM_EDITORS => custom_editor(&pkg, decl),
                _ => editor_panel(&pkg, decl),
            }
        };
        let view_with =
            |frames: &str| format!("id = \"v\"\ntitle = \"V\"\nweb = \"web/index.html\"\nframes = {frames}\n");
        let ok = check(
            VIEWS,
            &view_with(r#"["https://EXAMPLE.com/", "https://a.games.test:8443", "http://localhost:5173"]"#),
            header,
        )
        .unwrap();
        assert_eq!(
            ok.json["frames"],
            serde_json::json!(["https://example.com", "https://a.games.test:8443", "http://localhost:5173"])
        );
        assert!(
            check(VIEWS, "id = \"v\"\ntitle = \"V\"\nweb = \"web/index.html\"\n", header)
                .unwrap()
                .json
                .get("frames")
                .is_none()
        );
        let editor = "id = \"e\"\ntitle = \"E\"\npatterns = [\"*.x\"]\nweb = \"web/index.html\"\nframes = [\"https://example.com\"]\n";
        assert_eq!(
            check(CUSTOM_EDITORS, editor, header).unwrap().json["frames"],
            serde_json::json!(["https://example.com"])
        );
        let panel = "id = \"m\"\nweb = \"web/index.html\"\nwidth = 110\nframes = [\"https://example.com\"]\n";
        assert_eq!(
            check(EDITOR_PANELS, panel, header).unwrap().json["frames"],
            serde_json::json!(["https://example.com"])
        );

        for (frames, error) in [
            (r#"["https://other.com"]"#, "`net:other.com` capability"),
            (r#"["http://127.0.0.1:*"]"#, "`net:127.0.0.1` capability"),
            (r#"["https://games.test"]"#, "`net:games.test` capability"),
            (r#"["http://example.com"]"#, "https://, or http:// to localhost"),
            (r#"["ftp://example.com"]"#, "https://, or http:// to localhost"),
            (r#"["https://example.com/room"]"#, "no path"),
            (r#"["https://example.com?x"]"#, "no path"),
            (r#"["https://example.com/#x"]"#, "no path"),
            (r#"["https://*.games.test"]"#, "one exact host"),
            (r#"["https://me@example.com"]"#, "user name"),
            (r#"["example.com"]"#, "not a URL"),
            (r#"["data:text/html,x"]"#, "https://"),
        ] {
            let err = check(VIEWS, &view_with(frames), header).unwrap_err();
            assert!(err.contains(error), "{frames} → {err}");
        }
        let many = format!("[{}]", vec!["\"https://example.com\""; 17].join(", "));
        assert!(check(VIEWS, &view_with(&many), header).unwrap_err().contains("at most 16"));
        let older = header.replace("^1.16", "^1.15");
        assert!(check(VIEWS, &view_with(r#"["https://example.com"]"#), &older).unwrap_err().contains("1.16"));
        let code_view = "id = \"v\"\ntitle = \"V\"\nframes = [\"https://example.com\"]\n";
        assert!(check(VIEWS, code_view, header).unwrap_err().contains("for a web page"));
        // `net:ask` is not a listed host: the install page would not show the origin.
        let ask = header.replace("\"net:example.com\"", "\"net:ask\"");
        assert!(check(VIEWS, &view_with(r#"["https://example.com"]"#), &ask).unwrap_err().contains("capability"));
    }

    #[test]
    fn overlays_validate_api_size_anchor_when_and_page() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/overlay");
        // A Windows checkout may have CRLF line ends; the edits below match on `\n`.
        let source = std::fs::read_to_string(root.join("plugin.toml")).unwrap().replace("\r\n", "\n");
        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(OVERLAYS).into_iter().next().unwrap();
            overlay(&Package::new(manifest, root.clone()), decl)
        };
        let valid = check(&source).unwrap();
        assert_eq!(valid.key, "probe");
        assert_eq!(
            valid.json,
            serde_json::json!({
                "id": "probe", "web": "web/index.html", "width": 260, "height": 140,
                "anchor": "bottom-right", "interactive": true,
            })
        );
        assert_eq!(valid.files, [PathBuf::from("web/index.html")]);
        let placed =
            check(&source.replace("height = 140", "height = 140\nanchor = \"top-center\"\ninteractive = false"));
        let placed = placed.unwrap();
        assert_eq!(placed.json["anchor"], "top-center");
        assert_eq!(placed.json["interactive"], false);
        let when = source.replace("height = 140", "height = 140\nwhen = \"plugin.overlay.showing\"");
        assert_eq!(check(&when).unwrap().json["when"], "plugin.overlay.showing");
        for size in ["40", "800"] {
            assert!(check(&source.replace("width = 260", &format!("width = {size}"))).is_ok(), "{size}");
        }
        for (bad, error) in [
            (source.replace("^1.18", "^1.17"), "1.18"),
            (source.replace("width = 260", "width = 39"), "40–800"),
            (source.replace("height = 140", "height = 801"), "`height`"),
            (source.replace("height = 140\n", ""), "height"),
            (source.replace("height = 140", "height = 140\nanchor = \"left\""), "anchor"),
            (source.replace("height = 140", "height = 140\nwhen = \"a &&\""), "when"),
            (source.replace("height = 140", "height = 140\nfocus = true"), "focus"),
            (source.replace("web/index.html", "index.html"), "directory of its own"),
            (source.replace("web/index.html", "web/missing.html"), "no such file"),
            (source.replace(r#"id = "probe""#, r#"id = "Pro Be""#), "id"),
        ] {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(error), "{bad}\n→ {err}");
        }
    }

    #[test]
    fn caret_effects_require_a_unique_web_page_and_api_1_26() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/caret-effect");
        let source = std::fs::read_to_string(root.join("plugin.toml")).unwrap();
        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(CARET_EFFECTS).into_iter().next().unwrap();
            caret_effect(&Package::new(manifest, root.clone()), decl)
        };
        let valid = check(&source).unwrap();
        assert_eq!(valid.key, "probe");
        assert_eq!(valid.json, serde_json::json!({ "id": "probe", "web": "web/index.html" }));
        assert_eq!(valid.files, [PathBuf::from("web/index.html")]);
        let conditional = format!("{source}\nwhen = \"editorFocus\"");
        assert_eq!(check(&conditional).unwrap().json["when"], "editorFocus");
        let second = format!("{source}\n[[contributes.caretEffects]]\nid = \"other\"\nweb = \"web/index.html\"");
        assert!(check(&second).is_ok());
        for (bad, error) in [
            (second.replace("\"other\"", "\"probe\""), "duplicate caret effect id"),
            (source.replace("^1.26", "^1.25"), "new in plugin API 1.26"),
            (source.replace("web/index.html", "web/missing.html"), "no such file"),
            (source.replace(r#"id = "probe""#, r#"id = "Not valid""#), "id"),
            (format!("{source}\nwhen = \"a &&\""), "when"),
            (format!("{source}\ninteractive = true"), "interactive"),
            (format!("{source}\n[[contributes.progressBar]]\nid = \"probe\""), "same id"),
            (format!("{source}\n[[contributes.views]]\nid = \"probe\""), "same id"),
        ] {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(error), "{bad}\n→ {err}");
        }
    }

    #[test]
    fn progress_bar_validates_api_size_when_page_and_surfaces() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/progress-bar");
        let source = std::fs::read_to_string(root.join("plugin.toml")).unwrap().replace("\r\n", "\n");
        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(PROGRESS_BAR).into_iter().next().unwrap();
            progress_bar(&Package::new(manifest, root.clone()), decl)
        };
        let valid = check(&source).unwrap();
        assert_eq!(valid.key, "probe");
        assert_eq!(
            valid.json,
            serde_json::json!({ "id": "probe", "web": "web/index.html", "width": 120, "height": 20 })
        );
        assert_eq!(valid.files, [PathBuf::from("web/index.html")]);
        let when = source.replace("height = 20", "height = 20\nwhen = \"plugin.progress-bar.showing\"");
        assert_eq!(check(&when).unwrap().json["when"], "plugin.progress-bar.showing");
        let with_surfaces = |list: &str| source.replace("height = 20", &format!("height = 20\nsurfaces = {list}"));
        let explicit_status_bar = with_surfaces(r#"["status-bar"]"#);
        assert_eq!(check(&explicit_status_bar).unwrap().json["surfaces"], serde_json::json!(["status-bar"]));
        let api_28 = |s: String| s.replace("^1.23", "^1.28");
        assert_eq!(
            check(&api_28(with_surfaces(r#"["task-list"]"#))).unwrap().json["surfaces"],
            serde_json::json!(["task-list"])
        );
        assert_eq!(
            check(&api_28(with_surfaces(r#"["status-bar", "task-list"]"#))).unwrap().json["surfaces"],
            serde_json::json!(["status-bar", "task-list"])
        );
        assert_eq!(
            check(&api_28(with_surfaces(r#"["modal-dialog"]"#))).unwrap().json["surfaces"],
            serde_json::json!(["modal-dialog"])
        );
        assert_eq!(
            check(&api_28(with_surfaces(r#"["status-bar", "task-list", "modal-dialog"]"#))).unwrap().json["surfaces"],
            serde_json::json!(["status-bar", "task-list", "modal-dialog"])
        );
        for (bad, error) in [
            (with_surfaces("[]"), "`surfaces` must not be empty"),
            (with_surfaces(r#"["status-bar", "status-bar"]"#), "duplicate surface"),
            (api_28(with_surfaces(r#"["task-list", "task-list"]"#)), "duplicate surface"),
            (api_28(with_surfaces(r#"["modal-dialog", "modal-dialog"]"#)), "duplicate surface"),
            (with_surfaces(r#"["task-list"]"#).replace("^1.23", "^1.27"), "1.28"),
            (with_surfaces(r#"["modal-dialog"]"#).replace("^1.23", "^1.27"), "1.28"),
            (with_surfaces(r#"["project-opening"]"#), "project-opening"),
            (with_surfaces(r#"["status-bar", "settings-loading"]"#), "settings-loading"),
            (with_surfaces(r#"["status-bar", "modal"]"#), "unknown variant `modal`"),
            (format!("{source}\n[[contributes.views]]\nid = \"probe\"\ntitle = \"Probe\"\n"), "same id"),
            (format!("{source}\n[[contributes.webTabs]]\nid = \"probe\"\n"), "same id"),
            (source.replace("^1.23", "^1.22"), "1.23"),
            (source.replace("width = 120", "width = 39"), "40–400"),
            (source.replace("width = 120", "width = 401"), "`width`"),
            (source.replace("height = 20", "height = 3"), "`height`"),
            (source.replace("height = 20", "height = 33"), "`height`"),
            (source.replace("height = 20", "height = 20\nwhen = \"a &&\""), "when"),
            (source.replace("height = 20", "height = 20\ninteractive = true"), "interactive"),
            (source.replace("web/index.html", "web/missing.html"), "no such file"),
            (source.replace(r#"id = "probe""#, r#"id = "Pro Be""#), "id"),
        ] {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(error), "{bad}\n→ {err}");
        }
    }

    #[test]
    fn merge_editor_validates_api_command_when_code_and_count() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/merge-editor");
        let source = std::fs::read_to_string(root.join("plugin.toml")).unwrap().replace("\r\n", "\n");
        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(MERGE_EDITOR).into_iter().next().unwrap();
            merge_editor(&Package::new(manifest, root.clone()), decl)
        };
        let valid = check(&source).unwrap();
        assert_eq!(valid.key, "open");
        assert_eq!(valid.json, serde_json::json!({ "command": "open" }));
        let when = source.replace("command = \"open\"\n", "command = \"open\"\nwhen = \"resourceExtname != .lock\"\n");
        assert_eq!(check(&when).unwrap().json["when"], "resourceExtname != .lock");
        let second = "\n[[contributes.mergeEditor]]\ncommand = \"open\"\n";
        for (bad, error) in [
            (source.replace("command = \"open\"\n", "command = \"other\"\n"), "\"other\" is not declared"),
            (source.replace("^1.26", "^1.25"), "1.26"),
            (source.replace("command = \"open\"\n", "command = \"open\"\nwhen = \"a &&\"\n"), "when"),
            (source.replace("command = \"open\"\n", "command = \"open\"\ntitle = \"Merge\"\n"), "title"),
            (source.replace("wasm = \"dist/plugin.wasm\"\n", ""), "needs `wasm`"),
            (format!("{source}{second}"), "one merge editor"),
        ] {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(error), "{bad}\n→ {err}");
        }
    }

    #[test]
    fn url_handlers_validate_api_hosts_path_prefixes_command_when_and_code() {
        let dir = tempfile::tempdir().unwrap();
        let base = r#"id = "acme.links"
name = "Acme Links"
version = "0.1.0"
engines.openidea = "^1.26"
wasm = "dist/plugin.wasm"
[[contributes.commands]]
id = "open-url"
title = "Open Link"
hidden = true
[[contributes.urlHandlers]]
hosts = ["Slack.com", "*.slack.com", "files.slack.com"]
pathPrefixes = ["/archives/", "/docs/", "/canvas/"]
command = "open-url"
"#;
        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(URL_HANDLERS).into_iter().next().unwrap();
            url_handler(&Package::new(manifest, dir.path().to_path_buf()), decl)
        };
        let valid = check(base).unwrap();
        assert_eq!(valid.label, "slack.com, *.slack.com, files.slack.com");
        assert_eq!(valid.json["hosts"], serde_json::json!(["slack.com", "*.slack.com", "files.slack.com"]));
        assert_eq!(valid.json["pathPrefixes"], serde_json::json!(["/archives/", "/docs/", "/canvas/"]));
        assert_eq!(valid.json["command"], "open-url");
        assert_eq!(
            valid.capabilities,
            vec![
                Capability::UrlHandle("slack.com".into()),
                Capability::UrlHandle("*.slack.com".into()),
                Capability::UrlHandle("files.slack.com".into()),
            ]
        );

        let with_when = format!("{base}when = \"plugin.acme.links.ready\"\n");
        assert_eq!(check(&with_when).unwrap().json["when"], "plugin.acme.links.ready");

        for (bad, error) in [
            (base.replace("^1.26", "^1.25"), "1.26"),
            (base.replace("wasm = \"dist/plugin.wasm\"\n", ""), "needs `wasm`"),
            (base.replace("command = \"open-url\"", "command = \"missing\""), "\"missing\" is not declared"),
            (base.replace(r#"hosts = ["Slack.com", "*.slack.com", "files.slack.com"]"#, "hosts = []"), "1–32 hosts"),
            (
                base.replace(r#"hosts = ["Slack.com", "*.slack.com", "files.slack.com"]"#, r#"hosts = ["*.com"]"#),
                "wildcard host",
            ),
            (
                base.replace(r#"hosts = ["Slack.com", "*.slack.com", "files.slack.com"]"#, r#"hosts = ["*"]"#),
                "leading subdomain wildcard",
            ),
            (
                base.replace(
                    r#"hosts = ["Slack.com", "*.slack.com", "files.slack.com"]"#,
                    r#"hosts = ["https://slack.com"]"#,
                ),
                "valid domain name",
            ),
            (
                base.replace(
                    r#"pathPrefixes = ["/archives/", "/docs/", "/canvas/"]"#,
                    r#"pathPrefixes = ["archives/"]"#,
                ),
                "start with '/'",
            ),
            (
                base.replace(
                    r#"pathPrefixes = ["/archives/", "/docs/", "/canvas/"]"#,
                    r#"pathPrefixes = ["/docs?a=1"]"#,
                ),
                "must not contain whitespace",
            ),
            (format!("{base}when = \"a &&\"\n"), "when"),
            (format!("{base}extra = true\n"), "extra"),
        ] {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(error), "{bad}\n→ {err}");
        }
    }

    #[test]
    fn dialogs_validate_api_title_size_id_and_page() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("web")).unwrap();
        std::fs::write(dir.path().join("web/preview.html"), "<p>SQL</p>").unwrap();
        let source = r#"id = "sql"
name = "SQL"
version = "0.1.0"
engines.openidea = "^1.18"

[[contributes.dialogs]]
id = "preview"
title = "SQL Preview"
web = "web/preview.html"
width = 900
height = 600
"#;
        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(DIALOGS).into_iter().next().unwrap();
            dialog(&Package::new(manifest, dir.path().to_path_buf()), decl)
        };
        let valid = check(source).unwrap();
        assert_eq!((valid.key.as_str(), valid.label.as_str()), ("preview", "SQL Preview"));
        assert_eq!(
            valid.json,
            serde_json::json!({"id": "preview", "title": "SQL Preview", "web": "web/preview.html", "width": 900, "height": 600})
        );
        assert_eq!(valid.files, [PathBuf::from("web/preview.html")]);
        // API 1.21: a popup dialog.
        let popup = source.replace("^1.18", "^1.21").replace("height = 600", "height = 600\npopup = true");
        assert_eq!(check(&popup).unwrap().json["popup"], true);
        // API 1.28: modal dialog dismissed by clicking outside without closing on window blur.
        let outside =
            source.replace("^1.18", "^1.28").replace("height = 600", "height = 600\ndismissOnOutsideClick = true");
        assert_eq!(check(&outside).unwrap().json["dismissOnOutsideClick"], true);
        for (bad, error) in [
            (source.replace("height = 600", "height = 600\npopup = true"), "1.21"),
            (
                source.replace("^1.18", "^1.27").replace("height = 600", "height = 600\ndismissOnOutsideClick = true"),
                "1.28",
            ),
            (
                source
                    .replace("^1.18", "^1.28")
                    .replace("height = 600", "height = 600\nmodeless = true\ndismissOnOutsideClick = true"),
                "modeless",
            ),
            (source.replace("^1.18", "^1.17"), "1.18"),
            (source.replace("width = 900", "width = 319"), "320–1600"),
            (source.replace("height = 600", "height = 1201"), "`height`"),
            (source.replace(r#"title = "SQL Preview""#, r#"title = " ""#), "title"),
            (
                source.replace(
                    "height = 600",
                    "height = 600
modal = false",
                ),
                "modal",
            ),
            (source.replace("web/preview.html", "web/missing.html"), "no such file"),
            (source.replace(r#"id = "preview""#, r#"id = "Pre View""#), "id"),
            (format!("{source}\n[[contributes.views]]\nid = \"preview\"\ntitle = \"P\"\n"), "same id"),
        ] {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(error), "{bad}\n→ {err}");
        }
    }

    #[test]
    fn web_tabs_validate_api_fields_icons_frames_and_collisions() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("web")).unwrap();
        std::fs::create_dir_all(dir.path().join("icons")).unwrap();
        std::fs::write(dir.path().join("web/chat.html"), "<p>Chat</p>").unwrap();
        std::fs::write(
            dir.path().join("icons/chat.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>"#,
        )
        .unwrap();
        std::fs::write(
            dir.path().join("icons/chat_dark.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"/></svg>"#,
        )
        .unwrap();
        let source = r#"id = "slack"
name = "Slack"
version = "0.1.0"
engines.openidea = "^1.23"

[[contributes.webTabs]]
id = "conversation"
title = "Conversation"
icon = "icons/chat.svg"
iconDark = "icons/chat_dark.svg"
web = "web/chat.html"
"#;
        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(WEB_TABS).into_iter().next().unwrap();
            web_tab(&Package::new(manifest, dir.path().to_path_buf()), decl)
        };
        let valid = check(source).unwrap();
        assert_eq!((valid.key.as_str(), valid.label.as_str()), ("conversation", "Conversation"));
        assert_eq!(valid.json["keepAlive"], true);
        assert_eq!(valid.json["restorable"], true);
        assert!(valid.json.get("review").is_none());
        let review = format!("{source}\nreview = true\n");
        assert!(check(&review.replace("^1.23", "^1.26")).is_err_and(|e| e.contains("needs a plugin with code")));
        let with_code = review.replace("[[contributes.webTabs]]", "wasm = \"plugin.wasm\"\n[[contributes.webTabs]]");
        assert!(check(&with_code.replace("^1.23", "^1.25")).is_err_and(|e| e.contains("1.26")));
        assert_eq!(check(&with_code.replace("^1.23", "^1.26")).unwrap().json["review"], true);
        assert_eq!(
            valid.assets.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
            ["webTabIcon/conversation/light", "webTabIcon/conversation/dark"]
        );
        // Explicit keepAlive/restorable false + built-in icon.
        let minimal = r#"id = "slack"
name = "Slack"
version = "0.1.0"
engines.openidea = "^1.23"

[[contributes.webTabs]]
id = "chat"
title = "Chat"
icon = "comment"
web = "web/chat.html"
keepAlive = false
restorable = false
"#;
        let min_decl = check(minimal).unwrap();
        assert_eq!(min_decl.json["keepAlive"], false);
        assert_eq!(min_decl.json["restorable"], false);
        assert!(min_decl.assets.is_empty());

        for (bad, error) in [
            (source.replace("^1.23", "^1.22"), "1.23"),
            (source.replace(r#"title = "Conversation""#, r#"title = "   ""#), "titles"),
            (source.replace("web/chat.html", "web/missing.html"), "no such file"),
            (source.replace(r#"id = "conversation""#, r#"id = "Bad Id""#), "id"),
            (
                minimal.replace(r#"icon = "comment""#, "icon = \"comment\"\niconDark = \"icons/chat_dark.svg\""),
                "iconDark",
            ),
            (
                format!("{minimal}\n[[contributes.views]]\nid = \"chat\"\ntitle = \"V\"\n"),
                "already declares the same id",
            ),
            (
                format!(
                    "{minimal}\n[[contributes.webTabs]]\nid = \"chat\"\ntitle = \"Dup\"\nweb = \"web/chat.html\"\n"
                ),
                "duplicate web tab id",
            ),
            (format!("{minimal}frames = [\"https://example.com\"]\n"), "net:example.com"),
        ] {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(error), "{bad}\n→ {err}");
        }
    }

    #[test]
    fn run_config_types_validate_api_fields_icons_and_collisions() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("web")).unwrap();
        std::fs::create_dir_all(dir.path().join("icons")).unwrap();
        std::fs::write(dir.path().join("web/form.html"), "<form></form>").unwrap();
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>"#;
        std::fs::write(dir.path().join("icons/tomcat.svg"), svg).unwrap();
        std::fs::write(dir.path().join("icons/tomcat_dark.svg"), svg).unwrap();

        let minimal = r#"id = "acme.tomcat"
name = "Tomcat"
version = "0.1.0"
engines.openidea = "^1.20"

[[contributes.runConfigTypes]]
id = "smart-tomcat"
label = "SmartTomcat"
web = "web/form.html"
"#;
        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(RUN_CONFIG_TYPES).into_iter().next().unwrap();
            run_config_type(&Package::new(manifest, dir.path().to_path_buf()), decl)
        };

        let valid = check(minimal).unwrap();
        assert_eq!((valid.key.as_str(), valid.label.as_str()), ("smart-tomcat", "SmartTomcat"));
        assert_eq!(valid.files, [PathBuf::from("web/form.html")]);
        assert!(valid.assets.is_empty());

        let full = format!(
            "{minimal}\
description = \"Local Tomcat runner\"\n\
group = \"Servers\"\n\
icon = \"icons/tomcat.svg\"\n\
iconDark = \"icons/tomcat_dark.svg\"\n\
layout = \"full\"\n\
height = 420\n\
command = \"java\"\n\
args = [\"-jar\", \"bootstrap.jar\"]\n\
debugAdapter = \"java-debug\"\n\
terminal = false\n\
ownsWorkingDirectory = true\n\
ownsEnvironment = true\n\
prepareCommand = \"prepare\"\n\
matchConfigPrefix = \"smart-tomcat:\"\n\
defaults = {{ httpPort = \"8080\" }}\n\
\n\
[[contributes.commands]]\n\
id = \"prepare\"\n\
title = \"Prepare\"\n"
        );
        let valid_full = check(&full).unwrap();
        assert_eq!(valid_full.json["layout"], "full");
        assert_eq!(valid_full.json["height"], 420);
        assert_eq!(valid_full.json["ownsWorkingDirectory"], true);
        assert_eq!(valid_full.json["ownsEnvironment"], true);
        assert_eq!(valid_full.json["defaults"]["httpPort"], "8080");
        assert_eq!(
            valid_full.assets.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
            ["runConfigIcon/smart-tomcat", "runConfigIconDark/smart-tomcat"]
        );

        for (bad, error) in [
            (minimal.replace("^1.20", "^1.19"), "1.20"),
            (minimal.replace(r#"label = "SmartTomcat""#, r#"label = " ""#), "`label`"),
            (format!("{minimal}layout = \"modal\"\n"), "`layout`"),
            (format!("{minimal}height = 119\n"), "120–1200"),
            (format!("{minimal}height = 1201\n"), "120–1200"),
            (format!("{minimal}args = [\"--port\"]\n"), "requires `command`"),
            (format!("{minimal}command = \"java -jar\"\n"), "`command`"),
            (format!("{minimal}command = \"./bin/tool\"\n"), "`command`"),
            (format!("{minimal}prepareCommand = \"missing\"\n"), "not declared"),
            (format!("{minimal}icon = \"terminal\"\niconDark = \"icons/tomcat_dark.svg\"\n"), "`iconDark`"),
            (format!("{minimal}defaults = {{ \"\" = \"1\" }}\n"), "`defaults`"),
            (minimal.replace("web/form.html", "web/missing.html"), "no such file"),
            (format!("{minimal}\n[[contributes.views]]\nid = \"smart-tomcat\"\ntitle = \"V\"\n"), "already declares"),
            (
                format!(
                    "{minimal}\n[[contributes.dialogs]]\nid = \"smart-tomcat\"\ntitle = \"D\"\nweb = \"web/form.html\"\nwidth = 400\nheight = 300\n"
                ),
                "already declares",
            ),
        ] {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(error), "{bad}\n→ {err}");
        }
    }

    #[test]
    fn run_anything_validates_api_prefix_title_and_code() {
        let source = "id = \"go\"\nname = \"Go\"\nversion = \"0.1.0\"\nengines.openidea = \"^1.18\"\nwasm = \"p.wasm\"\n\n[[contributes.runAnything]]\nprefix = \"task\"\n";
        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(RUN_ANYTHING).into_iter().next().unwrap();
            run_anything(&Package::new(manifest, std::env::temp_dir()), decl)
        };
        let valid = check(source).unwrap();
        assert_eq!((valid.key.as_str(), valid.json.clone()), ("task", serde_json::json!({"prefix": "task"})));
        assert_eq!(check(&format!("{source}title = \"Go Task\"\n")).unwrap().json["title"], "Go Task");
        for prefix in ["go-task", "mvn.w", "x2"] {
            assert!(check(&source.replace("\"task\"", &format!("{prefix:?}"))).is_ok(), "{prefix}");
        }
        for (bad, error) in [
            (source.replace("^1.18", "^1.17"), "1.18".to_owned()),
            (source.replace("wasm = \"p.wasm\"\n", ""), "wasm".to_owned()),
            (format!("{source}command = \"x\"\n"), "command".to_owned()),
        ]
        .into_iter()
        .chain(
            ["Task", "task build", "", "-x", "t/x", &"t".repeat(33)]
                .map(|p| (source.replace("\"task\"", &format!("{p:?}")), "prefix".to_owned())),
        ) {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(&error), "{bad}\n→ {err}");
        }
    }

    fn package_with_catalogs(files: &[(&str, &str)]) -> (tempfile::TempDir, Package) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(LOCALES_DIR)).unwrap();
        for (name, text) in files {
            std::fs::write(dir.path().join(LOCALES_DIR).join(name), text).unwrap();
        }
        let src = "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"";
        let pkg = Package::new(ide_extension::Manifest::parse(src).unwrap(), dir.path().to_path_buf());
        (dir, pkg)
    }

    #[test]
    fn catalogs_become_assets_by_language_tag() {
        let (_dir, pkg) = package_with_catalogs(&[
            ("fr.json", r#"{"Refresh": "Actualiser"}"#),
            ("zh-CN.json", r#"{"Refresh": "刷新"}"#),
            ("notes.txt", "ignored"),
        ]);
        let decl = locales(&pkg, toml::Value::Table(Default::default())).unwrap();
        assert_eq!(decl.json["tags"], serde_json::json!(["fr", "zh-CN"]));
        assert_eq!(decl.assets.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["locale/fr", "locale/zh-CN"]);
    }

    #[test]
    fn backslash_and_backquote_keys_need_api_1_21() {
        let dir = tempfile::tempdir().unwrap();
        let check = |engines: &str, key: &str| {
            let source = format!(
                "id = \"p\"\nname = \"P\"\nversion = \"0.1.0\"\nengines.openidea = \"{engines}\"\n\n[[contributes.commands]]\nid = \"go\"\ntitle = \"Go\"\n\n[[contributes.keymaps]]\ncommand = \"go\"\nkey = \"{key}\"\n"
            );
            let manifest = ide_extension::Manifest::parse(&source)?;
            let decl = manifest.declarations(KEYMAPS).into_iter().next().unwrap();
            keymap(&Package::new(manifest, dir.path().to_path_buf()), decl)
        };
        assert!(check("^1.21", "Ctrl+Backslash").is_ok());
        assert!(check("^1.21", "Meta+K Ctrl+Backquote").is_ok());
        assert!(check("^1.20", "Ctrl+Backslash").unwrap_err().contains("1.21"));
        assert!(check("^1.20", "Ctrl+Slash").is_ok());
    }

    #[test]
    fn status_bar_validates_icon_and_empty_text() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("icons")).unwrap();
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>"#;
        std::fs::write(dir.path().join("icons/status.svg"), svg).unwrap();
        std::fs::write(dir.path().join("icons/status_dark.svg"), svg).unwrap();

        let check = |source: &str| {
            let manifest = ide_extension::Manifest::parse(source)?;
            let decl = manifest.declarations(STATUS_BAR).into_iter().next().unwrap();
            status_item(&Package::new(manifest, dir.path().to_path_buf()), decl)
        };

        let legacy = "id = \"p\"\nname = \"P\"\nversion = \"0.1.0\"\nengines.openidea = \"^1.0\"\n\n[[contributes.statusBar]]\nid = \"s\"\ntext = \"Hello\"\n";
        let legacy_out = check(legacy).unwrap();
        assert_eq!(legacy_out.label, "Hello");
        assert!(legacy_out.assets.is_empty());

        let svg_only = "id = \"p\"\nname = \"P\"\nversion = \"0.1.0\"\nengines.openidea = \"^1.21\"\n\n[[contributes.statusBar]]\nid = \"s\"\nicon = \"icons/status.svg\"\niconDark = \"icons/status_dark.svg\"\ntooltip = \"My Status\"\n";
        let svg_out = check(svg_only).unwrap();
        assert_eq!(svg_out.label, "My Status");
        assert_eq!(svg_out.files, [PathBuf::from("icons/status.svg"), PathBuf::from("icons/status_dark.svg")]);
        assert_eq!(
            svg_out.assets.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
            ["statusBarIcon/s/light", "statusBarIcon/s/dark"]
        );

        let builtin = "id = \"p\"\nname = \"P\"\nversion = \"0.1.0\"\nengines.openidea = \"^1.21\"\n\n[[contributes.statusBar]]\nid = \"s\"\nicon = \"terminal\"\n";
        let builtin_out = check(builtin).unwrap();
        assert_eq!(builtin_out.label, "s");
        assert!(builtin_out.assets.is_empty());

        // API 1.26: `when` hides the declared item while the clause is false.
        let gated = "id = \"p\"\nname = \"P\"\nversion = \"0.1.0\"\nengines.openidea = \"^1.26\"\n\n[[contributes.statusBar]]\nid = \"s\"\nicon = \"terminal\"\nwhen = \"workspaceContains:pom.xml\"\n";
        let gated_out = check(gated).unwrap();
        assert_eq!(gated_out.json["when"], "workspaceContains:pom.xml");
        assert!(check(&gated.replace("^1.26", "^1.25")).unwrap_err().contains("new in plugin API 1.26"));
        assert!(
            check(&gated.replace("workspaceContains:pom.xml", "workspaceContains:../x"))
                .unwrap_err()
                .contains("workspaceContains")
        );

        for (bad, error) in [
            (svg_only.replace("^1.21", "^1.20"), "1.21"),
            (legacy.replace("text = \"Hello\"", "text = \"\"").replace("^1.0", "^1.20"), "1.21"),
            (
                "id = \"p\"\nname = \"P\"\nversion = \"0.1.0\"\nengines.openidea = \"^1.21\"\n\n[[contributes.statusBar]]\nid = \"s\"\n"
                    .to_owned(),
                "`text`",
            ),
            (
                "id = \"p\"\nname = \"P\"\nversion = \"0.1.0\"\nengines.openidea = \"^1.21\"\n\n[[contributes.statusBar]]\nid = \"s\"\nicon = \"terminal\"\niconDark = \"icons/status_dark.svg\"\n"
                    .to_owned(),
                "`iconDark`",
            ),
            (svg_only.replace("icons/status.svg", "icons/missing.svg"), "no such file"),
        ] {
            let err = check(&bad).unwrap_err();
            assert!(err.contains(error), "{bad}\n→ {err}");
        }
    }

    #[test]
    fn invalid_catalogs_are_refused() {
        for (name, text) in [
            ("fr.json", "{"),
            ("fr.json", r#"["Refresh"]"#),
            ("fr.json", r#"{"Refresh": 3}"#),
            ("fr.json", r#"{"Refresh": {"a": "b"}}"#),
            ("french!.json", "{}"),
        ] {
            let (_dir, pkg) = package_with_catalogs(&[(name, text)]);
            assert!(locales(&pkg, toml::Value::Table(Default::default())).is_err(), "{name}: {text}");
        }
    }

    #[test]
    fn run_console_toolbar_and_owns_before_launch_require_api_21() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("web")).unwrap();
        std::fs::write(dir.path().join("web/form.html"), "<html></html>").unwrap();

        let bad_menu = ide_extension::Manifest::parse(
            "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.20\"\n\
             [[contributes.commands]]\nid = \"redeploy\"\ntitle = \"Redeploy\"\n\
             [[contributes.menus]]\nmenu = \"runConsole.toolbar\"\ncommand = \"redeploy\"\n",
        )
        .unwrap();
        let decl = bad_menu.declarations(MENUS).into_iter().next().unwrap();
        assert!(menu(&Package::new(bad_menu, dir.path().to_path_buf()), decl).is_err());

        let good_menu = ide_extension::Manifest::parse(
            "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.21\"\n\
             [[contributes.commands]]\nid = \"redeploy\"\ntitle = \"Redeploy\"\n\
             [[contributes.menus]]\nmenu = \"runConsole.toolbar\"\ncommand = \"redeploy\"\n",
        )
        .unwrap();
        let decl = good_menu.declarations(MENUS).into_iter().next().unwrap();
        assert!(menu(&Package::new(good_menu, dir.path().to_path_buf()), decl).is_ok());

        let bad_rc = ide_extension::Manifest::parse(
            "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.20\"\n\
             [[contributes.runConfigTypes]]\nid = \"t\"\nlabel = \"T\"\nweb = \"web/form.html\"\nownsBeforeLaunch = true\n",
        )
        .unwrap();
        let decl = bad_rc.declarations(RUN_CONFIG_TYPES).into_iter().next().unwrap();
        assert!(run_config_type(&Package::new(bad_rc, dir.path().to_path_buf()), decl).is_err());

        let good_rc = ide_extension::Manifest::parse(
            "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.21\"\n\
             [[contributes.runConfigTypes]]\nid = \"t\"\nlabel = \"T\"\nweb = \"web/form.html\"\nownsBeforeLaunch = true\n",
        )
        .unwrap();
        let decl = good_rc.declarations(RUN_CONFIG_TYPES).into_iter().next().unwrap();
        assert!(
            run_config_type(&Package::new(good_rc, dir.path().to_path_buf()), decl).unwrap().json["ownsBeforeLaunch"]
                == true
        );
    }

    #[test]
    fn custom_editor_toolbar_validates_api_view_layout_and_command() {
        let make_pkg = |api: &str, editors: &str| {
            let source = format!(
                "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"{api}\"\n\
                 [[contributes.commands]]\nid = \"run\"\ntitle = \"Run\"\nicon = \"run\"\n\
                 [[contributes.views]]\nid = \"panel\"\ntitle = \"Panel\"\nicon = \"plugin\"\nlocation = \"right\"\n\
                 {editors}"
            );
            Package::new(ide_extension::Manifest::parse(&source).unwrap(), PathBuf::from("/unused"))
        };
        let editors = "\
            [[contributes.customEditors]]\nid = \"split-ed\"\ntitle = \"Split\"\npatterns = [\"*.a\"]\nlayout = \"split\"\nweb = \"web/i.html\"\n\
            [[contributes.customEditors]]\nid = \"preview-ed\"\ntitle = \"Preview\"\npatterns = [\"*.b\"]\nlayout = \"preview\"\nweb = \"web/i.html\"\n\
            [[contributes.customEditors]]\nid = \"tab-ed\"\ntitle = \"Tab\"\npatterns = [\"*.c\"]\nlayout = \"tab\"\nweb = \"web/i.html\"\n\
            [[contributes.customEditors]]\nid = \"default-ed\"\ntitle = \"Default\"\npatterns = [\"*.d\"]\nweb = \"web/i.html\"\n";

        let pkg21 = make_pkg("^1.21", editors);
        let pkg20 = make_pkg("^1.20", editors);

        for view in ["split-ed", "preview-ed"] {
            let decl = toml::from_str(&format!(
                "menu = \"customEditor.toolbar\"\nview = \"{view}\"\ncommand = \"run\"\nwhen = \"editorLang == python\""
            ))
            .unwrap();
            let out = menu(&pkg21, decl).unwrap();
            assert_eq!(out.key, format!("customEditor.toolbar/{view}/run"));
            assert_eq!(out.json["menu"], "customEditor.toolbar");
            assert_eq!(out.json["view"], view);
            assert_eq!(out.json["command"], "run");
            assert_eq!(out.json["when"], "editorLang == python");
        }

        // Gated under API 1.21.
        let decl_split =
            toml::from_str("menu = \"customEditor.toolbar\"\nview = \"split-ed\"\ncommand = \"run\"").unwrap();
        assert!(menu(&pkg20, decl_split).unwrap_err().contains("1.21"));

        // Invalid declarations rejected with clear errors.
        for (raw, needle) in [
            ("menu = \"customEditor.toolbar\"\ncommand = \"run\"", "needs `view`"),
            ("menu = \"customEditor.toolbar\"\nview = \"missing\"\ncommand = \"run\"", "[[contributes.customEditors]]"),
            ("menu = \"customEditor.toolbar\"\nview = \"panel\"\ncommand = \"run\"", "[[contributes.customEditors]]"),
            ("menu = \"customEditor.toolbar\"\nview = \"tab-ed\"\ncommand = \"run\"", "layout = \"tab\""),
            ("menu = \"customEditor.toolbar\"\nview = \"default-ed\"\ncommand = \"run\"", "layout = \"tab\""),
            (
                "menu = \"customEditor.toolbar\"\nview = \"split-ed\"\ncommand = \"unknown\"",
                "not declared under [[contributes.commands]]",
            ),
            (
                "menu = \"customEditor.toolbar\"\nview = \"split-ed\"\ncommand = \"run\"\nsubmenu = \"Group\"",
                "only for context menus",
            ),
            (
                "menu = \"editor.title\"\nview = \"split-ed\"\ncommand = \"run\"",
                "`view` is only for viewItem.context and customEditor.toolbar",
            ),
        ] {
            let err = menu(&pkg21, toml::from_str(raw).unwrap()).unwrap_err();
            assert!(err.contains(needle), "{raw}\n-> {err}");
        }
    }

    #[test]
    fn custom_editor_tabs_layout_and_toolbar_validation() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("web")).unwrap();
        std::fs::write(dir.path().join("web/index.html"), "<html></html>").unwrap();

        let make_pkg = |api: &str, extra: &str| {
            let source = format!(
                "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"{api}\"\n\
                 [[contributes.commands]]\nid = \"run\"\ntitle = \"Run\"\nicon = \"run\"\n\
                 [[contributes.customEditors]]\nid = \"analyzer\"\ntitle = \"Dependency Analyzer\"\npatterns = [\"pom.xml\"]\nlayout = \"tabs\"\nweb = \"web/index.html\"\n{extra}"
            );
            Package::new(ide_extension::Manifest::parse(&source).unwrap(), dir.path().to_path_buf())
        };

        let pkg24 = make_pkg("^1.24", "");
        let decl24 = pkg24.manifest.declarations(CUSTOM_EDITORS).into_iter().next().unwrap();
        let out = custom_editor(&pkg24, decl24).unwrap();
        assert_eq!(out.json["layout"], "tabs");

        let pkg23 = make_pkg("^1.23", "");
        let decl23 = pkg23.manifest.declarations(CUSTOM_EDITORS).into_iter().next().unwrap();
        let err23 = custom_editor(&pkg23, decl23).unwrap_err();
        assert!(err23.contains("1.24"), "{err23}");

        let pkg_bin = make_pkg("^1.24", "binary = true\n");
        let decl_bin = pkg_bin.manifest.declarations(CUSTOM_EDITORS).into_iter().next().unwrap();
        let err_bin = custom_editor(&pkg_bin, decl_bin).unwrap_err();
        assert!(err_bin.contains("layout = \"tab\""), "{err_bin}");

        let toolbar_decl = toml::from_str(
            "menu = \"customEditor.toolbar\"\nview = \"analyzer\"\ncommand = \"run\"\nwhen = \"editorLang == xml\"",
        )
        .unwrap();
        let toolbar_out = menu(&pkg24, toolbar_decl).unwrap();
        assert_eq!(toolbar_out.key, "customEditor.toolbar/analyzer/run");
    }
}
