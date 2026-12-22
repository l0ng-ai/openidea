//! `plugin.toml`, the package manifest (plan 4.4).
//!
//! ```toml
//! id = "acme.rust-tools"          # optional publisher namespace before the first '.'
//! name = "Rust Tools"
//! version = "1.2.0"
//! engines.openidea = "^1.0"
//! wasm = "plugin.wasm"
//! activation = ["on-language:rust", "on-command:check"]
//!
//! [capabilities]
//! required = ["project.read", "editor.write"]
//! optional = ["net:crates.io", "process:cargo"]
//!
//! [[contributes.commands]]
//! id = "check"
//! title = "Check"
//! ```
//!
//! `contributes` is kept as raw TOML: each `contributes.<point>` is parsed and
//! validated by the extension point registered under that id
//! ([`crate::ExtensionRegistry`]), so new contribution types need no change here.
//!
//! Manifests in the 0.1 format (`openidea-api = "0.1"`, `permissions = [...]`)
//! still parse: permissions become required capabilities and the plugin is
//! activated at start-up, as before.

use crate::capability::Capability;
use crate::plugin_api::{ExportDecl, validate_calls};
use crate::plugin_point::PointDecl;
use crate::resolve::Dependency;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

pub const MANIFEST_FILE: &str = "plugin.toml";
/// The plugin API (engine) version this host implements.
pub const ENGINE_VERSION: &str = "1.28.0";
/// The most `[[screenshots]]` a plugin may have.
pub const MAX_SCREENSHOTS: usize = 5;
/// The longest `alt` of a screenshot, in characters.
pub const MAX_SCREENSHOT_ALT: usize = 300;
/// The longest `[capabilities.reasons]` entry, in characters: a sentence or two.
pub const MAX_CAPABILITY_REASON: usize = 500;
/// The 0.1 API, still accepted for contribution-only packages and 0.1 components.
pub const LEGACY_API: &str = "0.1";
/// Marketplace categories, in the order they are shown.
pub const CATEGORIES: &[&str] =
    &["languages", "themes", "icon-themes", "linters", "vcs", "ai", "frameworks", "tools", "other"];
/// Categories a plugin is listed under; later ones are ignored.
pub const MAX_CATEGORIES: usize = 3;

#[derive(Clone, Debug, PartialEq)]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    /// Markdown file for Settings › Plugins › Overview (`description-file`).
    pub description_file: Option<PathBuf>,
    pub authors: Vec<String>,
    pub homepage: Option<String>,
    pub license: Option<String>,
    /// Release notes of this version (Settings › Plugins › What's New).
    pub change_notes: Option<String>,
    /// Markdown file for Settings › Plugins › What's New (`change-notes-file`).
    pub change_notes_file: Option<PathBuf>,
    /// Marketplace categories as declared (see [`Manifest::categories`]).
    pub declared_categories: Vec<String>,
    /// SVG shown in Settings › Plugins and the marketplace.
    pub icon: Option<PathBuf>,
    /// Its variant for dark themes.
    pub icon_dark: Option<PathBuf>,
    /// `[[screenshots]]` (API 1.26): pictures for the Overview, in order.
    pub screenshots: Vec<Screenshot>,
    /// `engines.openidea` (a semver requirement), or the legacy `openidea-api`.
    pub engine: String,
    /// Written in the 0.1 format.
    pub legacy: bool,
    /// Component file relative to the package directory.
    pub wasm: Option<PathBuf>,
    pub activation: Vec<ActivationEvent>,
    pub capabilities: Capabilities,
    /// `[[depends]]`: plugins this one needs (API 1.5).
    pub depends: Vec<Dependency>,
    /// `[[extension-points]]`: what other plugins may contribute to this one (API 1.5).
    pub extension_points: Vec<PointDecl>,
    /// `[[exports]]`: APIs other plugins may call (API 1.26).
    pub exports: Vec<ExportDecl>,
    /// `contributes.<point>` → its declarations, validated by the extension points.
    pub contributes: toml::Table,
}

/// A picture of the plugin at work, shipped in its package.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Screenshot {
    /// PNG, JPEG or WebP file.
    pub path: PathBuf,
    /// What it shows, for people who can't see it.
    pub alt: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Capabilities {
    pub required: Vec<Capability>,
    pub optional: Vec<Capability>,
    /// `[capabilities.reasons]` (API 1.19): the plugin's own words on why it asks for a
    /// declared capability, keyed by the capability as printed (`net:127.0.0.1`). Shown
    /// below the host's description, never instead of it.
    pub reasons: BTreeMap<String, String>,
}

impl Capabilities {
    pub fn all(&self) -> impl Iterator<Item = &Capability> {
        self.required.iter().chain(&self.optional)
    }

    pub fn is_optional(&self, cap: &Capability) -> bool {
        self.optional.contains(cap) && !self.required.contains(cap)
    }

    /// The plugin's explanation of `cap`, if it gave one.
    pub fn reason(&self, cap: &Capability) -> Option<&str> {
        self.reasons.get(&cap.to_string()).map(String::as_str)
    }
}

/// When a plugin's code is instantiated (plan 4.4). Contributions are live
/// without it; code only runs once one of these fires.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ActivationEvent {
    /// One of the plugin's commands is run (`on-command:<id>`; `*` = any).
    Command(String),
    /// A file of this language is opened.
    Language(String),
    /// A file matching this glob (project-relative) is opened.
    File(String),
    /// One of the plugin's views is shown.
    View(String),
    /// Periodically: `on-schedule:<seconds>`. Does not keep the plugin alive.
    Schedule(u32),
    /// A workbench event of this kind (`on-event:file-saved`): the plugin is
    /// subscribed from the start, and activated to receive it.
    Event(String),
    /// Shortly after the workbench is ready.
    StartupFinished,
}

impl ActivationEvent {
    pub fn parse(s: &str) -> Result<Self, String> {
        let s = s.trim();
        if s == "on-startup-finished" {
            return Ok(Self::StartupFinished);
        }
        let (kind, arg) = s.split_once(':').ok_or_else(|| format!("unknown activation event {s:?}"))?;
        let arg = arg.trim();
        if arg.is_empty() {
            return Err(format!("activation event {s:?} needs a value"));
        }
        Ok(match kind {
            "on-command" => Self::Command(arg.into()),
            "on-language" => Self::Language(arg.into()),
            "on-file" => Self::File(arg.into()),
            "on-view" => Self::View(arg.into()),
            "on-schedule" => {
                let secs: u32 =
                    arg.trim_end_matches('s').parse().map_err(|_| format!("{s:?}: expected seconds, e.g. 300"))?;
                if secs < 60 {
                    return Err(format!("{s:?}: the shortest schedule is 60 seconds"));
                }
                Self::Schedule(secs)
            }
            "on-event" => {
                if !EVENT_KINDS.contains(&arg) {
                    return Err(format!("{s:?}: unknown event kind (one of {})", EVENT_KINDS.join(", ")));
                }
                Self::Event(arg.into())
            }
            _ => return Err(format!("unknown activation event {s:?}")),
        })
    }
}

/// Workbench event kinds (`on-event:<kind>`, WIT `events.event-kind`).
/// `scheduled` comes from `on-schedule` instead.
pub const EVENT_KINDS: &[&str] = &[
    "document-changed",
    "websocket-ready",
    "run-started",
    "run-output",
    "run-metrics",
    "run-exited",
    "terminal-exited",
    "content-tab-action",
    "diff-review-action",
    "file-closed",
    "settings-changed",
    "input-mode-changed",
    "extensions-changed",
    "file-opened",
    "file-saved",
    "files-changed",
    "editor-focused",
    "caret-moved",
    "editor-context-changed",
    "action-performed",
    "vcs-changed",
    "problems-changed",
    "problems-changed-paths",
    "window-focused",
    "project-closed",
    "watched-files-changed",
    "project-tree-expanded",
    "build-synced",
    "java-classes-redefined",
    "agent-limits-changed",
    "input-method-changed",
    "http-environment-changed",
];

impl std::fmt::Display for ActivationEvent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Command(c) => write!(f, "on-command:{c}"),
            Self::Language(l) => write!(f, "on-language:{l}"),
            Self::File(g) => write!(f, "on-file:{g}"),
            Self::View(v) => write!(f, "on-view:{v}"),
            Self::Schedule(s) => write!(f, "on-schedule:{s}"),
            Self::Event(k) => write!(f, "on-event:{k}"),
            Self::StartupFinished => f.write_str("on-startup-finished"),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
struct Raw {
    id: String,
    name: String,
    version: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    description_file: Option<PathBuf>,
    #[serde(default)]
    authors: Vec<String>,
    #[serde(default)]
    homepage: Option<String>,
    #[serde(default)]
    license: Option<String>,
    #[serde(default)]
    change_notes: Option<String>,
    #[serde(default)]
    change_notes_file: Option<PathBuf>,
    #[serde(default)]
    categories: Vec<String>,
    #[serde(default)]
    icon: Option<PathBuf>,
    #[serde(default)]
    icon_dark: Option<PathBuf>,
    #[serde(default)]
    screenshots: Vec<Screenshot>,
    #[serde(default)]
    engines: Option<Engines>,
    /// 0.1 format.
    #[serde(default)]
    openidea_api: Option<String>,
    #[serde(default)]
    wasm: Option<PathBuf>,
    #[serde(default)]
    activation: Option<Vec<String>>,
    #[serde(default)]
    capabilities: Option<RawCapabilities>,
    /// 0.1 format.
    #[serde(default)]
    permissions: Option<Vec<String>>,
    #[serde(default)]
    depends: Vec<Dependency>,
    #[serde(default)]
    extension_points: Vec<PointDecl>,
    #[serde(default)]
    exports: Vec<ExportDecl>,
    #[serde(default)]
    contributes: toml::Table,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Engines {
    openidea: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawCapabilities {
    #[serde(default)]
    required: Vec<String>,
    #[serde(default)]
    optional: Vec<String>,
    #[serde(default)]
    reasons: BTreeMap<String, String>,
}

impl Manifest {
    pub fn parse(src: &str) -> Result<Self, String> {
        let raw: Raw = toml::from_str(src).map_err(|e| e.to_string())?;
        let (engine, legacy) = match (raw.engines, raw.openidea_api) {
            (Some(e), None) => (e.openidea, false),
            (None, Some(api)) => (api, true),
            (Some(_), Some(_)) => return Err("use `engines.openidea`, not `openidea-api`".into()),
            (None, None) => return Err("missing `engines.openidea` (e.g. \"^1.0\")".into()),
        };
        if legacy && raw.capabilities.is_some() {
            return Err("`capabilities` requires `engines.openidea`; 0.1 manifests use `permissions`".into());
        }
        if !legacy && raw.permissions.is_some() {
            return Err("`permissions` is the 0.1 format; use `[capabilities] required = [...]`".into());
        }
        let parse_caps = |list: Vec<String>| -> Result<Vec<Capability>, String> {
            let mut out: Vec<Capability> = Vec::new();
            for s in list {
                let cap: Capability = s.parse()?;
                if !out.contains(&cap) {
                    out.push(cap);
                }
            }
            Ok(out)
        };
        let capabilities = match (raw.capabilities, raw.permissions) {
            (Some(c), _) => {
                let mut reasons = BTreeMap::new();
                for (key, text) in c.reasons {
                    // Keyed as the capability prints, so `net:Example.com` finds `net:example.com`.
                    let cap: Capability = key.parse().map_err(|e| format!("capabilities.reasons: {e}"))?;
                    reasons.insert(cap.to_string(), text);
                }
                Capabilities { required: parse_caps(c.required)?, optional: parse_caps(c.optional)?, reasons }
            }
            (None, Some(p)) => {
                Capabilities { required: parse_caps(p)?, optional: Vec::new(), reasons: BTreeMap::new() }
            }
            (None, None) => Capabilities::default(),
        };
        let activation = match raw.activation {
            Some(list) => list.iter().map(|s| ActivationEvent::parse(s)).collect::<Result<Vec<_>, _>>()?,
            // 0.1 plugins were activated at start-up; keep that until they move to 1.0.
            None if legacy && raw.wasm.is_some() => vec![ActivationEvent::StartupFinished],
            None => Vec::new(),
        };
        let m = Manifest {
            id: raw.id,
            name: raw.name,
            version: raw.version,
            description: raw.description,
            description_file: raw.description_file,
            authors: raw.authors,
            homepage: raw.homepage,
            license: raw.license,
            change_notes: raw.change_notes,
            change_notes_file: raw.change_notes_file,
            declared_categories: raw.categories,
            icon: raw.icon,
            icon_dark: raw.icon_dark,
            screenshots: raw.screenshots,
            engine,
            legacy,
            wasm: raw.wasm,
            activation,
            capabilities,
            depends: raw.depends,
            extension_points: raw.extension_points,
            exports: raw.exports,
            contributes: raw.contributes,
        };
        m.validate()?;
        Ok(m)
    }

    pub fn load(dir: &Path) -> Result<Self, String> {
        let path = dir.join(MANIFEST_FILE);
        let src = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        Self::parse(&src).map_err(|e| format!("{}: {e}", path.display()))
    }

    /// Refuses `what`, new in plugin API 1.`minor`, while `engines.openidea`
    /// still admits an older 1.x: those IDEs reject the manifest at install.
    pub fn needs_api(&self, what: &str, minor: u64) -> Result<(), String> {
        let older = |m| engine_compatible_with(&self.engine, &semver::Version::new(1, m, u64::MAX));
        if self.legacy || (0..minor).any(older) {
            return Err(format!("{what} is new in plugin API 1.{minor}: set engines.openidea to \"^1.{minor}\""));
        }
        Ok(())
    }

    fn validate(&self) -> Result<(), String> {
        validate_plugin_id(&self.id)?;
        if self.name.trim().is_empty() {
            return Err("`name` must not be empty".into());
        }
        if semver::Version::parse(&self.version).is_err() {
            return Err(format!("`version` must be a semantic version like 1.2.3, got {:?}", self.version));
        }
        if !engine_compatible(&self.engine, self.legacy) {
            return Err(if self.legacy {
                format!(
                    "unsupported openidea-api {:?} (this IDE implements {LEGACY_API} and {ENGINE_VERSION})",
                    self.engine
                )
            } else {
                format!("engines.openidea {:?} does not match this IDE's plugin API {ENGINE_VERSION}", self.engine)
            });
        }
        if let Some(wasm) = &self.wasm {
            check_relative(wasm, "wasm")?;
        }
        if let Some(icon) = &self.icon {
            self.needs_api("`icon`", 2)?;
            check_relative(icon, "icon")?;
        }
        if let Some(path) = &self.description_file {
            self.needs_api("`description-file`", 18)?;
            check_relative(path, "description-file")?;
        }
        if let Some(path) = &self.change_notes_file {
            self.needs_api("`change-notes-file`", 18)?;
            check_relative(path, "change-notes-file")?;
        }
        if !self.capabilities.reasons.is_empty() {
            self.needs_api("`capabilities.reasons`", 19)?;
        }
        let derived = self.derived_capabilities();
        let called = self.called_apis();
        for (key, text) in &self.capabilities.reasons {
            if !self.capabilities.all().chain(&derived).chain(&called).any(|c| c.to_string() == *key) {
                return Err(format!(
                    "capabilities.reasons: {key:?} is not under `required` or `optional`, nor comes from a contribution or `apis`"
                ));
            }
            if text.trim().is_empty() || text.chars().count() > MAX_CAPABILITY_REASON {
                return Err(format!(
                    "capabilities.reasons: the reason for {key:?} must be 1 to {MAX_CAPABILITY_REASON} characters"
                ));
            }
        }
        for cap in self.capabilities.required.iter().chain(&self.capabilities.optional) {
            if matches!(
                cap,
                Capability::IdeCommands | Capability::DatabaseSources | Capability::NetHttp(_) | Capability::Ipc(_)
            ) {
                self.needs_api(&format!("capability `{cap}`"), 4)?;
            }
            if matches!(cap, Capability::ProjectWrite | Capability::FsWrite(_)) {
                self.needs_api(&format!("capability `{cap}`"), 3)?;
            }
            if matches!(cap, Capability::NetAsk) {
                self.needs_api(&format!("capability `{cap}`"), 5)?;
            }
            if matches!(cap, Capability::Lsp(_)) {
                self.needs_api(&format!("capability `{cap}`"), 9)?;
            }
            if matches!(cap, Capability::BuildRead) {
                self.needs_api(&format!("capability `{cap}`"), 10)?;
            }
            if matches!(cap, Capability::AgentsLimits) {
                self.needs_api(&format!("capability `{cap}`"), 24)?;
            }
            if matches!(cap, Capability::BuildRun) {
                self.needs_api(&format!("capability `{cap}`"), 23)?;
            }
            if matches!(cap, Capability::ProjectStructure) {
                self.needs_api(&format!("capability `{cap}`"), 24)?;
            }
            if matches!(cap, Capability::ClipboardRead) {
                self.needs_api(&format!("capability `{cap}`"), 11)?;
            }
            if matches!(cap, Capability::DatabaseSchema) {
                self.needs_api(&format!("capability `{cap}`"), 20)?;
            }
            if matches!(cap, Capability::DatabaseQuery) {
                self.needs_api(&format!("capability `{cap}`"), 21)?;
            }
            if matches!(cap, Capability::Agents) {
                self.needs_api(&format!("capability `{cap}`"), 18)?;
            }
            if matches!(cap, Capability::RunMetrics) {
                self.needs_api(&format!("capability `{cap}`"), 28)?;
            }
            if matches!(cap, Capability::RunOutput | Capability::CodeSemantics) {
                self.needs_api(&format!("capability `{cap}`"), 21)?;
            }
            if matches!(cap, Capability::NetSetting { .. }) {
                self.needs_api(&format!("capability `{cap}`"), 18)?;
            }
            if matches!(cap, Capability::FsReadSetting(_)) {
                self.needs_api(&format!("capability `{cap}`"), 27)?;
            }
            if matches!(cap, Capability::JavaAgent) {
                return Err(
                    "`java.agent` comes from `[[contributes.javaAgents]]`: remove it from [capabilities]".into()
                );
            }
            if matches!(cap, Capability::PluginApi(_)) {
                return Err("`plugin:<api>` comes from `apis` in `[[depends]]`: remove it from [capabilities]".into());
            }
            if matches!(cap, Capability::UrlHandle(_)) {
                return Err(
                    "`url.handle:<host>` comes from `[[contributes.urlHandlers]]`: remove it from [capabilities]"
                        .into(),
                );
            }
        }
        if let Some(dark) = &self.icon_dark {
            if self.icon.is_none() {
                return Err("`icon-dark` needs `icon`".into());
            }
            check_relative(dark, "icon-dark")?;
        }
        if !self.screenshots.is_empty() {
            self.needs_api("`screenshots`", 26)?;
        }
        if self.screenshots.len() > MAX_SCREENSHOTS {
            return Err(format!("`screenshots`: at most {MAX_SCREENSHOTS}"));
        }
        for (i, shot) in self.screenshots.iter().enumerate() {
            check_relative(&shot.path, "screenshots: `path`")?;
            if self.screenshots[..i].iter().any(|s| s.path == shot.path) {
                return Err(format!("screenshots: {:?} is listed twice", shot.path.display()));
            }
            if shot.alt.trim().is_empty() || shot.alt.chars().count() > MAX_SCREENSHOT_ALT {
                return Err(format!(
                    "screenshots: the `alt` of {:?} must be 1 to {MAX_SCREENSHOT_ALT} characters",
                    shot.path.display()
                ));
            }
        }
        if self.wasm.is_none() && !self.activation.is_empty() {
            return Err("`activation` needs `wasm`: there is no code to activate".into());
        }
        let mut seen = BTreeSet::new();
        for event in &self.activation {
            if matches!(event, ActivationEvent::Event(kind) if matches!(kind.as_str(), "document-changed" | "websocket-ready"))
            {
                self.needs_api(&format!("`{event}`"), 6)?;
            }
            // Added after 1.7.0 shipped: a 1.7 host rejects the manifest, so the gate is the minor
            // that carries it.
            if matches!(event, ActivationEvent::Event(kind) if kind == "problems-changed") {
                self.needs_api(&format!("`{event}`"), 8)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if matches!(kind.as_str(), "file-closed" | "settings-changed" | "input-mode-changed" | "run-exited" | "terminal-exited" | "content-tab-action"))
            {
                self.needs_api(&format!("`{event}`"), 4)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if kind == "extensions-changed") {
                self.needs_api("`on-event:extensions-changed`", 5)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if kind == "files-changed") {
                self.needs_api("`on-event:files-changed`", 3)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if kind == "project-closed" || kind == "watched-files-changed")
            {
                self.needs_api(&format!("`{event}`"), 18)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if matches!(kind.as_str(), "run-started" | "run-output" | "project-tree-expanded"))
            {
                self.needs_api(&format!("`{event}`"), 21)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if kind == "run-metrics") {
                self.needs_api(&format!("`{event}`"), 28)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if kind == "editor-context-changed") {
                self.needs_api(&format!("`{event}`"), 27)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if kind == "problems-changed-paths" || kind == "window-focused")
            {
                self.needs_api(&format!("`{event}`"), 26)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if matches!(kind.as_str(), "input-method-changed" | "http-environment-changed"))
            {
                self.needs_api(&format!("`{event}`"), 25)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if matches!(kind.as_str(), "agent-limits-changed" | "diff-review-action"))
            {
                self.needs_api(&format!("`{event}`"), 24)?;
            }
            if matches!(event, ActivationEvent::Event(kind) if matches!(kind.as_str(), "build-synced" | "java-classes-redefined"))
            {
                self.needs_api(&format!("`{event}`"), 23)?;
            }
            if !seen.insert(event) {
                return Err(format!("duplicate activation event {event}"));
            }
        }
        for c in &self.declared_categories {
            validate_item_id(c, "category")?;
        }
        self.validate_relations()?;
        for (point, decls) in &self.contributes {
            validate_point_id(point)?;
            if !matches!(decls, toml::Value::Array(_) | toml::Value::Table(_)) {
                return Err(format!("`contributes.{point}` must be a table or an array of tables"));
            }
        }
        Ok(())
    }

    /// `[[depends]]`, `[[extension-points]]` and `[[exports]]`.
    fn validate_relations(&self) -> Result<(), String> {
        if !self.depends.is_empty() {
            self.needs_api("`[[depends]]`", 5)?;
        }
        if !self.extension_points.is_empty() {
            self.needs_api("`[[extension-points]]`", 5)?;
        }
        let mut required = BTreeSet::new();
        for dep in &self.depends {
            validate_plugin_id(&dep.id)?;
            if dep.id == self.id {
                return Err(format!("`depends`: {} cannot depend on itself", self.id));
            }
            if let Some(req) = &dep.version
                && semver::VersionReq::parse(req).is_err()
            {
                return Err(format!(
                    "`depends`: {:?} is not a version requirement like \"^1.2\" (plugin {})",
                    req, dep.id
                ));
            }
            if !required.insert(&dep.id) {
                return Err(format!("`depends`: {} is listed twice", dep.id));
            }
            if !dep.apis.is_empty() {
                self.needs_api("`apis` in `[[depends]]`", 26)?;
                if self.wasm.is_none() {
                    return Err("`apis` in `[[depends]]` needs `wasm`: there is no code to call them".into());
                }
                validate_calls(&dep.id, &dep.apis)?;
            }
        }
        let mut declared = BTreeSet::new();
        for point in &self.extension_points {
            point.validate(&self.id)?;
            if !declared.insert(&point.id) {
                return Err(format!("extension point {} is declared twice", point.id));
            }
        }
        if !self.exports.is_empty() {
            self.needs_api("`[[exports]]`", 26)?;
            if self.wasm.is_none() {
                return Err("`[[exports]]` needs `wasm`: there is no code to answer calls".into());
            }
        }
        let mut derived = self.derived_capabilities();
        derived.extend(self.called_apis());
        let mut exported = BTreeSet::new();
        for export in &self.exports {
            export.validate(&self.id)?;
            if !exported.insert(&export.id) {
                return Err(format!("export {} is declared twice", export.id));
            }
            if let Some(cap) = export.uses.iter().find(|cap| !self.declares(cap) && !derived.contains(cap)) {
                return Err(format!(
                    "export {}: `uses` lists `{cap}`, which the plugin doesn't ask for under [capabilities]",
                    export.id
                ));
            }
        }
        Ok(())
    }

    /// `plugin:<api>` for every API listed under `apis` in `[[depends]]`.
    pub fn called_apis(&self) -> Vec<Capability> {
        self.depends.iter().flat_map(|dep| dep.apis.keys()).cloned().map(Capability::PluginApi).collect()
    }

    /// Capabilities the plugin's contributions bring without being listed under `[capabilities]`:
    /// `java.agent` from `[[contributes.javaAgents]]`, `project.read` from
    /// `[[contributes.documentIndexers]]`, and `url.handle:<host>` from
    /// `[[contributes.urlHandlers]]` (the extension points in `ide-host` add them to the grant).
    pub fn derived_capabilities(&self) -> Vec<Capability> {
        let mut out: Vec<Capability> =
            [("javaAgents", Capability::JavaAgent), ("documentIndexers", Capability::ProjectRead)]
                .into_iter()
                .filter(|(point, _)| self.contributes.contains_key(*point))
                .map(|(_, cap)| cap)
                .collect();
        for decl in self.declarations("urlHandlers") {
            if let Some(hosts) = decl.get("hosts").and_then(toml::Value::as_array) {
                for raw in hosts.iter().filter_map(toml::Value::as_str) {
                    if let Ok(host) = crate::capability::valid_url_handler_host(raw) {
                        let cap = Capability::UrlHandle(host);
                        if !out.contains(&cap) {
                            out.push(cap);
                        }
                    }
                }
            }
        }
        out
    }

    /// Declared capabilities and any additional ones from validated contributions,
    /// with their optional status. Refusing a contribution's capability leaves
    /// the rest of the plugin working.
    pub fn capabilities_with_contributions<'a>(
        &'a self,
        derived: &'a [Capability],
    ) -> impl Iterator<Item = (&'a Capability, bool)> {
        self.capabilities
            .all()
            .map(|cap| (cap, self.capabilities.is_optional(cap)))
            .chain(derived.iter().filter(|cap| !self.declares(cap)).map(|cap| (cap, true)))
    }

    /// The declarations of one extension point: `[[contributes.x]]` gives
    /// several, `[contributes.x]` one.
    pub fn declarations(&self, point: &str) -> Vec<toml::Value> {
        match self.contributes.get(point) {
            Some(toml::Value::Array(items)) => items.clone(),
            Some(single @ toml::Value::Table(_)) => vec![single.clone()],
            _ => Vec::new(),
        }
    }

    /// Number of declarations per extension point (for listings before loading).
    pub fn declaration_counts(&self) -> Vec<(String, u32)> {
        self.contributes.keys().map(|p| (p.clone(), self.declarations(p).len() as u32)).collect()
    }

    /// Publisher namespace: the id's part before the first `.` (`acme` in `acme.tools`).
    pub fn publisher(&self) -> Option<&str> {
        self.id.split_once('.').map(|(p, _)| p)
    }

    /// Whether `cap` is declared (required or optional).
    pub fn declares(&self, cap: &Capability) -> bool {
        self.capabilities.all().any(|c| c.covers(cap))
    }
}

impl Manifest {
    /// Its marketplace categories, in [`CATEGORIES`] order: the first
    /// [`MAX_CATEGORIES`] declared that this IDE knows; without any, those its
    /// contributions imply (themes, icon themes, languages), else `other`.
    pub fn categories(&self) -> Vec<String> {
        let pick = |f: &dyn Fn(&str) -> bool| CATEGORIES.iter().filter(|c| f(c)).map(|c| c.to_string()).collect();
        let mut known: Vec<&str> = Vec::new();
        for d in &self.declared_categories {
            if CATEGORIES.contains(&d.as_str()) && !known.contains(&d.as_str()) && known.len() < MAX_CATEGORIES {
                known.push(d);
            }
        }
        let mut out: Vec<String> = pick(&|c| known.contains(&c));
        if out.is_empty() {
            out = pick(&|c| match c {
                "themes" => self.contributes.contains_key("themes"),
                "icon-themes" => self.contributes.contains_key("iconThemes"),
                "languages" => self.contributes.contains_key("languages"),
                _ => false,
            });
        }
        if out.is_empty() {
            out.push("other".into());
        }
        out
    }

    /// Declared categories this IDE doesn't know (ignored).
    pub fn unknown_categories(&self) -> Vec<&str> {
        self.declared_categories.iter().map(String::as_str).filter(|c| !CATEGORIES.contains(c)).collect()
    }
}

/// Whether this host can load a plugin written for `engine`.
pub fn engine_compatible(engine: &str, legacy: bool) -> bool {
    if legacy {
        return engine == LEGACY_API || engine.strip_prefix(LEGACY_API).is_some_and(|rest| rest.starts_with('.'));
    }
    engine_compatible_with(engine, &semver::Version::parse(ENGINE_VERSION).expect("valid engine version"))
}

fn engine_compatible_with(engine: &str, api: &semver::Version) -> bool {
    semver::VersionReq::parse(engine).is_ok_and(|req| req.matches(api))
}

/// Segments of `[a-z0-9][a-z0-9_-]*` joined by `.` (an optional publisher
/// namespace first), at most 64 chars.
pub fn validate_plugin_id(id: &str) -> Result<(), String> {
    let ok = id.len() <= 64 && !id.is_empty() && id.split('.').all(segment_ok);
    if ok {
        Ok(())
    } else {
        Err(format!(
            "invalid plugin id {id:?}: use a-z, 0-9, '-', '_' in '.'-separated parts (e.g. acme.tools), max 64"
        ))
    }
}

/// `[a-z0-9][a-z0-9._-]*`, at most 64 chars (commands, themes, views…).
pub fn validate_item_id(id: &str, what: &str) -> Result<(), String> {
    let ok_first = id.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    let ok_rest = id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | '.'));
    if ok_first && ok_rest && id.len() <= 64 {
        Ok(())
    } else {
        Err(format!("invalid {what} {id:?}: use a-z, 0-9, '.', '-', '_', starting with a letter or digit (max 64)"))
    }
}

/// Extension point ids: `camelCase` or `kebab-case` words, dots allowed (`iconThemes`, `menus`).
/// Points declared by plugins are `<plugin id>.<name>`, which may be longer and contain `_`.
pub fn validate_point_id(id: &str) -> Result<(), String> {
    let ok = !id.is_empty()
        && id.len() <= 128
        && id.starts_with(|c: char| c.is_ascii_lowercase())
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'));
    if ok { Ok(()) } else { Err(format!("invalid contribution point {id:?}")) }
}

fn segment_ok(s: &str) -> bool {
    s.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

/// Package paths must stay inside the package directory.
pub fn check_relative(path: &Path, what: &str) -> Result<(), String> {
    let ok = !path.as_os_str().is_empty() && path.components().all(|c| matches!(c, Component::Normal(_)));
    if ok { Ok(()) } else { Err(format!("{what} {:?} must be a relative path inside the plugin", path.display())) }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FULL: &str = r#"
        id = "acme.rust-tools"
        name = "Rust Tools"
        version = "1.2.0"
        engines.openidea = "^1.0"
        wasm = "plugin.wasm"
        activation = ["on-language:rust", "on-command:check", "on-schedule:300"]

        [capabilities]
        required = ["project.read", "editor.write"]
        optional = ["net:crates.io", "process:cargo"]

        [[contributes.commands]]
        id = "check"
        title = "%check.title%"

        [[contributes.menus]]
        menu = "editor.context"
        command = "check"
        when = "editorLang == rust"

        [contributes.settings]
        schema = "settings.schema.json"
    "#;

    #[test]
    fn event_activation() {
        assert_eq!(ActivationEvent::parse("on-event:file-saved"), Ok(ActivationEvent::Event("file-saved".into())));
        assert_eq!(ActivationEvent::Event("vcs-changed".into()).to_string(), "on-event:vcs-changed");
        assert_eq!(
            ActivationEvent::parse("on-event:files-changed"),
            Ok(ActivationEvent::Event("files-changed".into()))
        );
        assert!(ActivationEvent::parse("on-event:document-changed").is_ok());
        assert!(ActivationEvent::parse("on-event:websocket-ready").is_ok());
        assert_eq!(
            ActivationEvent::parse("on-event:project-tree-expanded"),
            Ok(ActivationEvent::Event("project-tree-expanded".into()))
        );
        let err = ActivationEvent::parse("on-event:keystroke").unwrap_err();
        assert!(err.contains("unknown event kind") && err.contains("action-performed"), "{err}");
        assert!(ActivationEvent::parse("on-event:scheduled").is_err(), "declared with on-schedule");
    }

    #[test]
    fn categories_are_declared_or_implied() {
        let head = "id = \"acme.x\"\nname = \"X\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n";
        let m = |rest: &str| Manifest::parse(&format!("{head}{rest}"));
        // Declared, in the catalogue's order; unknown ones (a newer IDE's) are ignored.
        let declared = m("categories = [\"tools\", \"vcs\", \"robots\"]\n").unwrap();
        assert_eq!(declared.categories(), ["vcs", "tools"]);
        assert_eq!(declared.unknown_categories(), ["robots"]);
        // None declared: implied by the contributions, else `other`.
        let theme = m("[[contributes.themes]]\nid = \"t\"\n[[contributes.languages]]\nid = \"l\"\n").unwrap();
        assert_eq!(theme.categories(), ["languages", "themes"]);
        let declared_wins = m("categories = [\"tools\"]\n[[contributes.languages]]\nid = \"l\"\n").unwrap();
        assert_eq!(declared_wins.categories(), ["tools"]);
        assert_eq!(m("").unwrap().categories(), ["other"]);
        // At most three: the first ones declared.
        let many = m("categories = [\"vcs\", \"ai\", \"vcs\", \"tools\", \"themes\"]\n").unwrap();
        assert_eq!(many.categories(), ["vcs", "ai", "tools"]);
        assert!(m("categories = [\"Bad Name\"]\n").is_err());
    }

    #[test]
    fn parses_the_02_format() {
        let m = Manifest::parse(FULL).unwrap();
        assert_eq!(m.publisher(), Some("acme"));
        assert!(!m.legacy);
        assert_eq!(m.activation.len(), 3);
        assert_eq!(m.activation[2], ActivationEvent::Schedule(300));
        assert_eq!(m.capabilities.required, vec![Capability::ProjectRead, Capability::EditorWrite]);
        assert!(m.capabilities.is_optional(&Capability::Process("cargo".into())));
        assert_eq!(m.declarations("commands").len(), 1);
        assert_eq!(m.declarations("settings").len(), 1, "a single table is one declaration");
        assert!(m.declarations("nope").is_empty());
        let counts: Vec<_> = m.declaration_counts();
        assert!(counts.contains(&("menus".into(), 1)));
    }

    #[test]
    fn parses_the_01_format() {
        let m = Manifest::parse(
            "id = \"hello\"\nname = \"Hello\"\nversion = \"0.1.0\"\nopenidea-api = \"0.1\"\nwasm = \"dist/plugin.wasm\"\n\
             permissions = [\"project-read\", \"editor-write\"]\n[[contributes.commands]]\nid = \"x\"\ntitle = \"X\"",
        )
        .unwrap();
        assert!(m.legacy);
        assert_eq!(m.capabilities.required, vec![Capability::ProjectRead, Capability::EditorWrite]);
        assert_eq!(m.activation, vec![ActivationEvent::StartupFinished]);
        assert_eq!(m.publisher(), None);
    }

    fn err(src: &str) -> String {
        Manifest::parse(src).unwrap_err()
    }

    #[test]
    fn rejects_invalid_manifests() {
        let base = |extra: &str| format!("id = \"ok\"\nname = \"N\"\nversion = \"1.0.0\"\n{extra}");
        assert!(err(&base("")).contains("engines.openidea"));
        assert!(err(&base("engines.openidea = \"^0.3\"")).contains("does not match"));
        assert!(err(&base("engines.openidea = \"^2\"")).contains("does not match"));
        assert!(err(&base("engines.openidea = \"^0.2\"")).contains("does not match"));
        assert!(err(&base("openidea-api = \"0.2\"")).contains("unsupported"));
        assert!(err(&base("engines.openidea = \"^1.0\"\npermissions = [\"project-read\"]")).contains("0.1 format"));
        assert!(
            err(&base("engines.openidea = \"^1.0\"\n[capabilities]\nrequired = [\"network\"]")).contains("unknown")
        );
        assert!(err(&base("engines.openidea = \"^1.0\"\nwasm = \"../x.wasm\"")).contains("relative path"));
        assert!(err(&base("engines.openidea = \"^1.0\"\nactivation = [\"on-command:x\"]")).contains("needs `wasm`"));
        assert!(
            err(&base("engines.openidea = \"^1.0\"\nwasm = \"p.wasm\"\nactivation = [\"on-boot\"]"))
                .contains("unknown")
        );
        assert!(
            err(&base("engines.openidea = \"^1.0\"\nwasm = \"p.wasm\"\nactivation = [\"on-schedule:5\"]"))
                .contains("60 seconds")
        );
        assert!(err(&base("engines.openidea = \"^1.0\"\nbogus = 1")).contains("unknown field"));
        assert!(err(&base("engines.openidea = \"^1.0\"\ncontributes.commands = 3")).contains("table"));
        assert!(
            err("id = \"Bad\"\nname = \"N\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"").contains("plugin id")
        );
        assert!(
            err("id = \"a..b\"\nname = \"N\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"").contains("plugin id")
        );
        assert!(err("id = \"ok\"\nname = \"N\"\nversion = \"1.0\"\nengines.openidea = \"^1.0\"").contains("version"));
    }

    const BASE: &str = "id = \"ok\"\nname = \"N\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.2\"\n";

    #[test]
    fn files_changed_activation_needs_api_1_3() {
        let activation = "wasm = \"plugin.wasm\"\nactivation = [\"on-event:files-changed\"]\n";
        for engine in ["^1.0", "^1.2", ">=1.1, <2"] {
            let base = BASE.replace("^1.2", engine);
            assert!(err(&format!("{base}{activation}")).contains("new in plugin API 1.3"), "{engine}");
        }
        for engine in ["^1.3", ">=1.3, <2"] {
            Manifest::parse(&format!("{}{activation}", BASE.replace("^1.2", engine))).unwrap();
        }
        Manifest::parse(&format!("{BASE}{}", activation.replace("files-changed", "file-saved"))).unwrap();
    }

    #[test]
    fn write_capabilities_need_api_1_3() {
        for cap in ["project.write", "fs.write:~/tool"] {
            let caps = format!("[capabilities]\noptional = [\"{cap}\"]\n");
            assert!(err(&format!("{BASE}{caps}")).contains("new in plugin API 1.3"), "{cap}");
            let m = Manifest::parse(&format!("{}{caps}", BASE.replace("^1.2", "^1.3"))).unwrap();
            assert_eq!(m.capabilities.optional[0].to_string(), cap);
        }
    }

    #[test]
    fn language_server_capabilities_need_api_1_9() {
        let caps = "[capabilities]
required = [\"lsp:phoxite\"]
";
        for engine in ["^1.2", "^1.8"] {
            assert!(
                err(&format!("{}{caps}", BASE.replace("^1.2", engine))).contains("new in plugin API 1.9"),
                "{engine}"
            );
        }
        let m = Manifest::parse(&format!("{}{caps}", BASE.replace("^1.2", "^1.9"))).unwrap();
        assert_eq!(m.capabilities.required, [Capability::Lsp("phoxite".into())]);
    }

    #[test]
    fn the_build_capability_needs_api_1_10() {
        let caps = "[capabilities]\noptional = [\"build.read\"]\n";
        assert!(err(&format!("{}{caps}", BASE.replace("^1.2", "^1.9"))).contains("new in plugin API 1.10"));
        let m = Manifest::parse(&format!("{}{caps}", BASE.replace("^1.2", "^1.10"))).unwrap();
        assert_eq!(m.capabilities.optional, [Capability::BuildRead]);
    }

    #[test]
    fn capability_reasons_explain_declared_capabilities_from_api_1_19() {
        let caps = "[capabilities]\nrequired = [\"net:Example.com\"]\noptional = [\"clipboard.read\"]\n\
                    [capabilities.reasons]\n\"net:Example.com\" = \"Fetches the schema.\"\n\
                    \"clipboard.read\" = \"Imports a log you copied.\"\n";
        assert!(err(&format!("{}{caps}", BASE.replace("^1.2", "^1.18"))).contains("new in plugin API 1.19"));
        let src = |caps: &str| format!("{}{caps}", BASE.replace("^1.2", "^1.19"));
        let m = Manifest::parse(&src(caps)).unwrap();
        // Keyed as the capability prints.
        assert_eq!(m.capabilities.reason(&Capability::Net("example.com".into())), Some("Fetches the schema."));
        assert_eq!(m.capabilities.reason(&Capability::ClipboardRead), Some("Imports a log you copied."));
        assert_eq!(m.capabilities.reason(&Capability::ProjectRead), None);

        let undeclared =
            "[capabilities]\nrequired = [\"project.read\"]\n[capabilities.reasons]\n\"project.write\" = \"x\"\n";
        assert!(err(&src(undeclared)).contains("not under `required` or `optional`"));
        let invalid = "[capabilities]\nrequired = [\"project.read\"]\n[capabilities.reasons]\n\"teleport\" = \"x\"\n";
        assert!(err(&src(invalid)).contains("capabilities.reasons"));
        let empty = "[capabilities]\nrequired = [\"project.read\"]\n[capabilities.reasons]\n\"project.read\" = \" \"\n";
        assert!(err(&src(empty)).contains("1 to 500 characters"));
        let long = format!(
            "[capabilities]\nrequired = [\"project.read\"]\n[capabilities.reasons]\n\"project.read\" = \"{}\"\n",
            "x".repeat(MAX_CAPABILITY_REASON + 1)
        );
        assert!(err(&src(&long)).contains("1 to 500 characters"));
    }

    #[test]
    fn capability_reasons_explain_capabilities_that_contributions_bring() {
        let src = |rest: &str| format!("{}{rest}", BASE.replace("^1.2", "^1.26"));
        let reason = "[capabilities.reasons]\n\"java.agent\" = \"Captures the SQL MyBatis runs.\"\n";
        let agent = "[[contributes.javaAgents]]\npath = \"agent.jar\"\n";
        let m = Manifest::parse(&src(&format!("{reason}{agent}"))).unwrap();
        assert_eq!(m.derived_capabilities(), [Capability::JavaAgent]);
        assert_eq!(m.capabilities.reason(&Capability::JavaAgent), Some("Captures the SQL MyBatis runs."));
        assert!(err(&src(reason)).contains("nor comes from a contribution"), "no javaAgents declaration");

        let url_reason = "[capabilities.reasons]\n\"url.handle:*.slack.com\" = \"Opens Slack links in tabs.\"\n";
        let handler = "[[contributes.urlHandlers]]\nhosts = [\"*.Slack.com\", \"app.slack.com\"]\ncommand = \"open\"\n";
        let m = Manifest::parse(&src(&format!("{url_reason}{handler}"))).unwrap();
        assert_eq!(
            m.derived_capabilities(),
            [Capability::UrlHandle("*.slack.com".into()), Capability::UrlHandle("app.slack.com".into())]
        );
        assert_eq!(
            m.capabilities.reason(&Capability::UrlHandle("*.slack.com".into())),
            Some("Opens Slack links in tabs.")
        );
        assert!(err(&src(url_reason)).contains("nor comes from a contribution"), "no urlHandlers declaration");
        let direct = "[capabilities]\noptional = [\"url.handle:*.slack.com\"]\n";
        assert!(err(&src(direct)).contains("contributes.urlHandlers"));
    }

    #[test]
    fn the_clipboard_read_capability_needs_api_1_11() {
        let caps = "[capabilities]\noptional = [\"clipboard.read\"]\n";
        assert!(err(&format!("{}{caps}", BASE.replace("^1.2", "^1.10"))).contains("new in plugin API 1.11"));
        let m = Manifest::parse(&format!("{}{caps}", BASE.replace("^1.2", "^1.11"))).unwrap();
        assert_eq!(m.capabilities.optional, [Capability::ClipboardRead]);
    }

    #[test]
    fn setting_derived_net_capabilities_need_the_current_api_minor() {
        for cap in ["net:setting:server", "net.http:setting:server"] {
            let caps = format!("[capabilities]\noptional = [\"{cap}\"]\n");
            assert!(
                err(&format!("{}{caps}", BASE.replace("^1.2", "^1.17"))).contains("new in plugin API 1.18"),
                "{cap}"
            );
            let m = Manifest::parse(&format!("{}{caps}", BASE.replace("^1.2", "^1.18"))).unwrap();
            assert_eq!(m.capabilities.optional.len(), 1, "{cap}");
            assert_eq!(m.capabilities.optional[0].to_string(), cap);
        }
    }

    #[test]
    fn java_agent_capability_is_not_declared() {
        for list in ["required", "optional"] {
            let caps = format!("[capabilities]\n{list} = [\"java.agent\"]\n");
            assert!(err(&format!("{}{caps}", BASE.replace("^1.2", "^1.10"))).contains("contributes.javaAgents"));
        }
    }

    #[test]
    fn parses_icons() {
        let m = Manifest::parse(&format!("{BASE}icon = \"icon.svg\"\nicon-dark = \"icon_dark.svg\"\n")).unwrap();
        assert_eq!(m.icon.as_deref(), Some(Path::new("icon.svg")));
        assert_eq!(m.icon_dark.as_deref(), Some(Path::new("icon_dark.svg")));
        assert_eq!(Manifest::parse(BASE).unwrap().icon, None);
    }

    #[test]
    fn screenshots_need_alt_text_and_a_path_in_the_package() {
        let base = BASE.replace("^1.2", "^1.26");
        let shot = |path: &str, alt: &str| format!("\n[[screenshots]]\npath = \"{path}\"\nalt = \"{alt}\"\n");
        let m = Manifest::parse(&format!("{base}{}{}", shot("a.png", "Endpoints"), shot("b.png", "Settings"))).unwrap();
        assert_eq!(m.screenshots.iter().map(|s| s.alt.as_str()).collect::<Vec<_>>(), ["Endpoints", "Settings"]);
        assert!(err(&format!("{base}{}", shot("a.png", " "))).contains("must be 1 to"));
        assert!(err(&format!("{base}{}", shot("../a.png", "A"))).contains("relative path"));
        assert!(err(&format!("{base}{}{}", shot("a.png", "A"), shot("a.png", "B"))).contains("listed twice"));
        let six: String = (0..6).map(|i| shot(&format!("{i}.png"), "A")).collect();
        assert!(err(&format!("{base}{six}")).contains("at most 5"));
        let old = base.replace("^1.26", "^1.25");
        assert!(err(&format!("{old}{}", shot("a.png", "A"))).contains("new in plugin API 1.26"));
    }

    #[test]
    fn rejects_invalid_icons() {
        assert!(err(&format!("{BASE}icon-dark = \"d.svg\"\n")).contains("`icon-dark` needs `icon`"));
        assert!(err(&format!("{BASE}icon = \"../x.svg\"\n")).contains("icon"));
        assert!(err(&format!("{BASE}icon = \"/abs.svg\"\n")).contains("icon"));
        assert!(err(&format!("{BASE}icon = \"i.svg\"\nicon-dark = \"../d.svg\"\n")).contains("icon-dark"));
        for engine in ["^1.0", ">=1.1, <2"] {
            let old = BASE.replace("^1.2", engine);
            assert!(err(&format!("{old}icon = \"i.svg\"\n")).contains("new in plugin API 1.2"), "{engine}");
        }
    }

    #[test]
    fn ids() {
        assert!(validate_plugin_id("openidea.material-icons").is_ok());
        assert!(validate_plugin_id("hello_2").is_ok());
        assert!(validate_plugin_id(".x").is_err());
        assert!(validate_item_id("word-count.v2_x", "command id").is_ok());
        assert!(validate_item_id("-x", "command id").is_err());
        assert!(validate_point_id("iconThemes").is_ok());
        assert!(validate_point_id("Icon").is_err());
        assert!(engine_compatible("1.0", false));
        assert!(engine_compatible(">=1.0, <2", false));
        assert!(!engine_compatible("^0.2", false), "0.x components don't run on 1.0");
        assert!(engine_compatible("0.1.3", true));
        assert!(!engine_compatible("0.10", true));
    }
}

#[cfg(test)]
mod api14_tests {
    use super::*;
    #[test]
    fn new_capabilities_and_activations_require_api_1_4() {
        for declaration in [
            "[capabilities]\nrequired = [\"net.http:example.com\"]",
            "[capabilities]\noptional = [\"ipc:$TMPDIR/test-*\"]",
            "activation = [\"on-event:file-closed\"]",
            "activation = [\"on-event:settings-changed\"]",
            "activation = [\"on-event:input-mode-changed\"]",
            "activation = [\"on-event:run-exited\"]",
            "activation = [\"on-event:terminal-exited\"]",
            "activation = [\"on-event:content-tab-action\"]",
        ] {
            for engine in ["^1.0", "^1.3", "^1.4"] {
                let manifest = format!(
                    "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nengines.openidea = '{engine}'\n{declaration}\n"
                );
                let parsed = Manifest::parse(&manifest);
                if engine == "^1.4" {
                    parsed.unwrap();
                } else {
                    assert!(parsed.unwrap_err().contains("new in plugin API 1.4"));
                }
            }
        }
    }
}

#[cfg(test)]
mod relations_tests {
    use super::*;

    const HEAD: &str = "id = \"acme.app\"\nname = \"App\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.5\"\n";

    fn parse(rest: &str) -> Result<Manifest, String> {
        Manifest::parse(&format!("{HEAD}{rest}"))
    }

    #[test]
    fn parses_depends_and_extension_points() {
        let m = parse(
            r#"
            [[depends]]
            id = "acme.base"
            version = "^0.2"

            [[depends]]
            id = "acme.extra"
            optional = true

            [[extension-points]]
            id = "acme.app.hooks"
            required = ["name"]
            fields = { name = "string" }

            [[contributes."acme.base.things"]]
            name = "x"
            "#,
        )
        .unwrap();
        assert_eq!(m.depends.len(), 2);
        assert_eq!(m.depends[0].version.as_deref(), Some("^0.2"));
        assert!(m.depends[1].optional);
        assert_eq!(m.extension_points[0].id, "acme.app.hooks");
        assert_eq!(m.declarations("acme.base.things").len(), 1);
    }

    #[test]
    fn the_new_keys_need_api_1_5() {
        let older =
            "id = \"acme.app\"\nname = \"App\"\nversion = \"1.0.0\"\nwasm = \"p.wasm\"\nengines.openidea = \"^1.4\"\n";
        let err = Manifest::parse(&format!("{older}[[depends]]\nid = \"acme.base\"\n")).unwrap_err();
        assert!(err.contains("new in plugin API 1.5"), "{err}");
        let err = Manifest::parse(&format!("{older}[[extension-points]]\nid = \"acme.app.x\"\n")).unwrap_err();
        assert!(err.contains("new in plugin API 1.5"), "{err}");
        let err = Manifest::parse(&format!("{older}activation = [\"on-event:extensions-changed\"]\n")).unwrap_err();
        assert!(err.contains("new in plugin API 1.5"), "{err}");
        let current = older.replace("^1.4", "^1.5");
        assert!(Manifest::parse(&format!("{current}activation = [\"on-event:extensions-changed\"]\n")).is_ok());
    }

    #[test]
    fn refuses_bad_dependencies() {
        assert!(parse("[[depends]]\nid = \"acme.app\"\n").unwrap_err().contains("itself"));
        assert!(parse("[[depends]]\nid = \"Bad Id\"\n").unwrap_err().contains("invalid plugin id"));
        assert!(
            parse("[[depends]]\nid = \"acme.base\"\nversion = \"one\"\n").unwrap_err().contains("version requirement")
        );
        let twice = "[[depends]]\nid = \"acme.base\"\n[[depends]]\nid = \"acme.base\"\n";
        assert!(parse(twice).unwrap_err().contains("listed twice"));
        assert!(parse("[[depends]]\nid = \"acme.base\"\nunknown = 1\n").is_err());
    }

    #[test]
    fn refuses_points_outside_the_plugins_namespace() {
        let err = parse("[[extension-points]]\nid = \"other.thing\"\n").unwrap_err();
        assert!(err.contains("acme.app.<name>"), "{err}");
        let twice = "[[extension-points]]\nid = \"acme.app.x\"\n[[extension-points]]\nid = \"acme.app.x\"\n";
        assert!(parse(twice).unwrap_err().contains("declared twice"));
    }

    #[test]
    fn plugin_ids_with_underscores_work_as_contribution_keys() {
        assert!(validate_point_id("my_tools.base.things").is_ok());
        assert!(validate_point_id("Bad").is_err());
    }
}

#[cfg(test)]
mod exports_tests {
    use super::*;
    use crate::capability::Risk;

    const HEAD: &str = r#"
        id = "acme.orm"
        name = "ORM"
        version = "1.0.0"
        engines.openidea = "^1.26"
        wasm = "p.wasm"
        capabilities.required = ["project.read"]
        capabilities.optional = ["process:mvn", "net:*.example.com"]
    "#;
    const EXPORT: &str = r#"
        [[exports]]
        id = "acme.orm.entities"
        version = "1.0"
        description = "Entities of the project"
        methods = ["list", "describe"]
        uses = ["project.read"]
    "#;
    const CALL: &str = r#"
        [[depends]]
        id = "acme.base"
        optional = true
        apis = { "acme.base.things" = "^1.2" }
    "#;

    fn parse(rest: &str) -> Result<Manifest, String> {
        Manifest::parse(&format!("{HEAD}{rest}"))
    }

    /// The error of [`EXPORT`] with `from` replaced.
    fn export_err(from: &str, to: &str) -> String {
        assert!(EXPORT.contains(from), "{from}");
        parse(&EXPORT.replace(from, to)).unwrap_err()
    }

    #[test]
    fn parses_exports_and_the_apis_a_plugin_calls() {
        let m = parse(&format!("{EXPORT}{CALL}")).unwrap();
        let export = &m.exports[0];
        assert_eq!(export.id, "acme.orm.entities");
        assert_eq!(export.api_version(), Some(semver::Version::new(1, 0, 0)));
        assert_eq!(export.methods, ["list", "describe"]);
        assert_eq!(export.uses, [Capability::ProjectRead]);
        assert_eq!(m.depends[0].apis["acme.base.things"], "^1.2");
        let full = parse(&EXPORT.replace("\"1.0\"", "\"2.1.3\"")).unwrap();
        assert_eq!(full.exports[0].api_version(), Some(semver::Version::new(2, 1, 3)));
    }

    #[test]
    fn the_risk_comes_from_uses_and_can_only_be_raised() {
        let risk = |uses: &str, risk: &str| {
            parse(&EXPORT.replace("[\"project.read\"]", &format!("{uses}\n{risk}"))).map(|m| m.exports[0].risk())
        };
        assert_eq!(risk("[]", ""), Ok(Risk::Low));
        assert_eq!(risk("['project.read']", ""), Ok(Risk::Low));
        assert_eq!(risk("['project.read', 'process:mvn']", ""), Ok(Risk::High));
        assert_eq!(risk("['project.read']", "risk = 'medium'"), Ok(Risk::Medium));
        assert_eq!(risk("['process:mvn']", "risk = 'high'"), Ok(Risk::High));
        let err = risk("['process:mvn']", "risk = 'low'").unwrap_err();
        assert!(err.contains("can only be raised") && err.contains("high"), "{err}");
    }

    #[test]
    fn uses_only_capabilities_the_plugin_has() {
        let err = export_err("project.read", "vcs.read");
        assert!(err.contains("`vcs.read`") && err.contains("[capabilities]"), "{err}");
        parse(&EXPORT.replace("project.read", "net:api.example.com")).expect("covered by net:*.example.com");
        let derived = "[[contributes.documentIndexers]]\nextensions = ['java']\n";
        let head = HEAD.replace("[\"project.read\"]", "[]");
        Manifest::parse(&format!("{head}{EXPORT}{derived}")).expect("project.read comes from the indexer");
    }

    #[test]
    fn refuses_bad_exports() {
        for (from, to, expected) in [
            ("acme.orm.entities", "other.entities", "acme.orm.<name>"),
            ("acme.orm.entities", "acme.orm", "acme.orm.<name>"),
            ("acme.orm.entities", "acme.ormx.entities", "acme.orm.<name>"),
            ("acme.orm.entities", "acme.orm.Entities", "acme.orm.<name>"),
            ("\"1.0\"", "\"one\"", "`version`"),
            ("\"1.0\"", "\"^1.0\"", "`version`"),
            ("Entities of the project", " ", "`description`"),
            ("[\"list\", \"describe\"]", "[]", "`methods`"),
            ("\"describe\"", "\"list\"", "listed twice"),
            ("\"describe\"", "\"Describe it\"", "invalid method"),
            ("project.read", "no.such.thing", "no.such.thing"),
        ] {
            let err = export_err(from, to);
            assert!(err.contains(expected), "{to}: {err}");
        }
        assert!(parse(&format!("{EXPORT}{EXPORT}")).unwrap_err().contains("declared twice"));
        assert!(parse(&format!("{EXPORT}\nunknown = 1\n")).is_err());
    }

    #[test]
    fn a_called_api_is_a_permission_that_only_apis_declares() {
        let api = "plugin:acme.base.things";
        let reasons =
            HEAD.replace("wasm =", &format!("capabilities.reasons = {{ \"{api}\" = \"To list things\" }}\nwasm ="));
        let m = Manifest::parse(&format!("{reasons}{CALL}")).unwrap();
        assert_eq!(m.called_apis(), [Capability::PluginApi("acme.base.things".into())]);
        assert!(Manifest::parse(&reasons).unwrap_err().contains("capabilities.reasons"));

        // An API may be answered with the help of another one, which makes it high-risk.
        let export = EXPORT.replace("project.read", api);
        assert_eq!(parse(&format!("{export}{CALL}")).unwrap().exports[0].risk(), Risk::High);
        assert!(parse(&export).unwrap_err().contains(api));

        let declared = HEAD.replace("[\"project.read\"]", &format!("[\"{api}\"]"));
        assert!(Manifest::parse(&format!("{declared}{CALL}")).unwrap_err().contains("`apis` in `[[depends]]`"));
    }

    #[test]
    fn refuses_calls_to_apis_the_dependency_cannot_expose() {
        let err = parse(&CALL.replace("acme.base.things", "acme.other.things")).unwrap_err();
        assert!(err.contains("acme.base.<name>"), "{err}");
        let err = parse(&CALL.replace("^1.2", "one")).unwrap_err();
        assert!(err.contains("version requirement") && err.contains("acme.base.things"), "{err}");
    }

    #[test]
    fn both_need_api_1_26_and_code() {
        for declaration in [EXPORT, CALL] {
            let older = HEAD.replace("^1.26", "^1.25");
            let err = Manifest::parse(&format!("{older}{declaration}")).unwrap_err();
            assert!(err.contains("new in plugin API 1.26"), "{err}");
            let no_code = HEAD.replace("wasm = \"p.wasm\"", "");
            let err = Manifest::parse(&format!("{no_code}{declaration}")).unwrap_err();
            assert!(err.contains("needs `wasm`"), "{err}");
        }
    }
}

#[cfg(test)]
mod commands_api_tests {
    use super::*;
    #[test]
    fn ide_commands_requires_api_1_4() {
        let manifest = "id = \"test\"\nname = \"Test\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.3\"\n[capabilities]\nrequired = [\"ide.commands\"]\n";
        assert!(Manifest::parse(manifest).unwrap_err().contains("1.4"));
        assert!(Manifest::parse(&manifest.replace("^1.3", "^1.4")).is_ok());
    }
}

#[cfg(test)]
mod net_ask_api_tests {
    use super::*;
    #[test]
    fn api_1_5_declarations_require_api_1_5() {
        for declaration in ["[capabilities]\nrequired = [\"net:ask\"]", "[capabilities]\noptional = [\"net:ask\"]"] {
            for engine in ["^1.4", "^1.5"] {
                let manifest = format!(
                    "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nengines.openidea = '{engine}'\n{declaration}\n"
                );
                let parsed = Manifest::parse(&manifest);
                if engine == "^1.5" {
                    parsed.unwrap();
                } else {
                    assert!(parsed.unwrap_err().contains("new in plugin API 1.5"), "{engine}");
                }
            }
        }
    }

    #[test]
    fn realtime_events_require_api_1_6() {
        for declaration in
            ["activation = [\"on-event:document-changed\"]", "activation = [\"on-event:websocket-ready\"]"]
        {
            for engine in ["^1.5", "^1.6"] {
                let manifest = format!(
                    "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nengines.openidea = '{engine}'\n{declaration}\n"
                );
                let parsed = Manifest::parse(&manifest);
                if engine == "^1.6" {
                    parsed.unwrap();
                } else {
                    assert!(parsed.unwrap_err().contains("new in plugin API 1.6"), "{engine}");
                }
            }
        }
    }

    #[test]
    fn project_closed_and_watched_files_events_require_api_1_18() {
        for kind in ["project-closed", "watched-files-changed"] {
            for engine in ["^1.17", "^1.18"] {
                let manifest = format!(
                    "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nengines.openidea = '{engine}'\nactivation = [\"on-event:{kind}\"]\n"
                );
                let parsed = Manifest::parse(&manifest);
                if engine == "^1.18" {
                    parsed.unwrap();
                } else {
                    assert!(parsed.unwrap_err().contains("new in plugin API 1.18"), "{kind} {engine}");
                }
            }
        }
    }

    #[test]
    fn project_tree_expanded_requires_api_1_21() {
        for engine in ["^1.20", "^1.21"] {
            let manifest = format!(
                "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nengines.openidea = '{engine}'\nactivation = [\"on-event:project-tree-expanded\"]\n"
            );
            let parsed = Manifest::parse(&manifest);
            if engine == "^1.21" {
                parsed.unwrap();
            } else {
                assert!(parsed.unwrap_err().contains("new in plugin API 1.21"), "{engine}");
            }
        }
    }

    #[test]
    fn input_method_and_http_environment_events_require_api_1_25() {
        for event in ["input-method-changed", "http-environment-changed"] {
            for engine in ["^1.24", "^1.25"] {
                let manifest = format!(
                    "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nengines.openidea = '{engine}'\nactivation = [\"on-event:{event}\"]\n"
                );
                let parsed = Manifest::parse(&manifest);
                if engine == "^1.25" {
                    parsed.unwrap();
                } else {
                    assert!(parsed.unwrap_err().contains("new in plugin API 1.25"), "{event} {engine}");
                }
            }
        }
    }

    #[test]
    fn run_metrics_needs_api_1_28() {
        for declaration in ["[capabilities]\noptional = ['run.metrics']", "activation = ['on-event:run-metrics']"] {
            let manifest = |api| {
                format!(
                    "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nengines.openidea = '{api}'\n{declaration}\n"
                )
            };
            assert!(
                Manifest::parse(&manifest("^1.27")).unwrap_err().contains("new in plugin API 1.28"),
                "{declaration}"
            );
            Manifest::parse(&manifest("^1.28")).unwrap();
        }
    }

    #[test]
    fn editor_context_requires_api_1_27() {
        let manifest = "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nactivation = ['on-event:editor-context-changed']";
        let parse = |engine| Manifest::parse(&format!("{manifest}\nengines.openidea = '{engine}'"));
        assert!(parse("^1.26").unwrap_err().contains("new in plugin API 1.27"));
        parse("^1.27").unwrap();
    }

    #[test]
    fn problems_changed_paths_and_window_focused_require_api_1_26() {
        for event in ["problems-changed-paths", "window-focused"] {
            for engine in ["^1.25", "^1.26"] {
                let manifest = format!(
                    "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nengines.openidea = '{engine}'\nactivation = [\"on-event:{event}\"]\n"
                );
                let parsed = Manifest::parse(&manifest);
                if engine == "^1.26" {
                    parsed.unwrap();
                } else {
                    assert!(parsed.unwrap_err().contains("new in plugin API 1.26"), "{event} {engine}");
                }
            }
        }
    }

    #[test]
    fn agent_limits_require_api_1_24() {
        for declaration in [
            "activation = ['on-event:agent-limits-changed']",
            "[capabilities]\nrequired = ['agents.limits']",
            "[capabilities]\noptional = ['agents.limits']",
        ] {
            let manifest = |engine: &str| {
                format!(
                    "id='test'\nname='Test'\nversion='1.0.0'\nwasm='plugin.wasm'\nengines.openidea='{engine}'\n{declaration}"
                )
            };
            let error = Manifest::parse(&manifest("^1.23")).unwrap_err();
            assert!(error.contains("new in plugin API 1.24"), "{declaration}: {error}");
            Manifest::parse(&manifest("^1.24")).unwrap();
        }
    }

    #[test]
    fn build_synced_requires_api_1_23() {
        for engine in ["^1.22", "^1.23"] {
            let manifest = format!(
                "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nengines.openidea = '{engine}'\nactivation = [\"on-event:build-synced\"]\n"
            );
            let parsed = Manifest::parse(&manifest);
            if engine == "^1.23" {
                parsed.unwrap();
            } else {
                assert!(parsed.unwrap_err().contains("new in plugin API 1.23"), "{engine}");
            }
        }
    }

    #[test]
    fn java_classes_redefined_event_requires_api_1_23() {
        for engine in ["^1.22", "^1.23"] {
            let manifest = format!(
                "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nwasm = 'plugin.wasm'\nengines.openidea = '{engine}'\nactivation = [\"on-event:java-classes-redefined\"]\n"
            );
            let parsed = Manifest::parse(&manifest);
            if engine == "^1.23" {
                parsed.unwrap();
            } else {
                assert!(parsed.unwrap_err().contains("new in plugin API 1.23"), "{engine}");
            }
        }
    }

    #[test]
    fn doc_files_require_api_1_18_and_relative_paths() {
        for field in ["description-file", "change-notes-file"] {
            for engine in ["^1.17", "^1.18"] {
                let manifest = format!(
                    "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nengines.openidea = '{engine}'\n{field} = 'docs.md'\n"
                );
                let parsed = Manifest::parse(&manifest);
                if engine == "^1.18" {
                    parsed.unwrap();
                } else {
                    assert!(parsed.unwrap_err().contains("new in plugin API 1.18"), "{field} {engine}");
                }
            }
            for bad in ["../escape.md", "/abs/path.md"] {
                let manifest = format!(
                    "id = 'test'\nname = 'Test'\nversion = '0.1.0'\nengines.openidea = '^1.18'\n{field} = '{bad}'\n"
                );
                assert!(Manifest::parse(&manifest).unwrap_err().contains("relative path"), "{field} {bad}");
            }
        }
    }
}
