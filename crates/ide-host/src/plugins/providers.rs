//! Editor providers of plugins: completion, inline
//! completion, code actions, go to definition and gutter line markers, for
//! the languages a plugin declares. The host calls only plugins whose
//! declaration matches, so the others stay unloaded.
//!
//! ```toml
//! [[contributes.providers]]
//! kinds = ["definition", "line-markers"]
//! languages = ["java", "xml"]        # editor language ids; "*" for any
//! ```
//!
//! And `[[contributes.secrets]]`: secrets the user can store for the plugin
//! (shown in Settings › Plugins), used only through `net` request headers.
//!
//! ```toml
//! [[contributes.secrets]]
//! name = "api-key"
//! label = "API key"
//! description = "Create one at https://example.com/keys"
//! ```
//!
//! And `[[contributes.secretGroups]]` (API 1.26): a namespace whose entries a plugin
//! creates at runtime with `host::secret_set("<group>/<id>", …)`, usable as
//! `{{secret:<group>/<id>}}`. Settings › Plugins shows one row per group.
//!
//! ```toml
//! [[contributes.secretGroups]]
//! name = "credential"
//! label = "Connection passwords"
//! ```

use ide_extension::{
    Capability, Disposable, ExtensionPoint, Package, Placement, Prepared, UiDecl, UiStore, decode, validate_item_id,
};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

pub const POINT_ID: &str = "providers";
pub const SECRETS_POINT: &str = "secrets";
pub const SECRET_GROUPS_POINT: &str = "secretGroups";

/// What a plugin can provide in the editor.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    Completion,
    InlineCompletion,
    CodeActions,
    Definition,
    LineMarkers,
    SemanticTokens,
    Hover,
    HoverAppend,
    InlayHints,
    Diagnostics,
    Formatting,
    SignatureHelp,
    DocumentHighlights,
    DocumentLinks,
    CodeLenses,
    SelectionRanges,
    Folding,
    Colors,
    DocumentSymbols,
    Implementation,
    TypeDefinition,
    GutterActions,
    HoverActions,
    Injections,
    SyntaxDecorations,
    Rename,
    RenamePolicy,
    RenderedDoc,
}

impl ProviderKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Completion => "completion",
            Self::InlineCompletion => "inline-completion",
            Self::CodeActions => "code-actions",
            Self::Definition => "definition",
            Self::LineMarkers => "line-markers",
            Self::SemanticTokens => "semantic-tokens",
            Self::Hover => "hover",
            Self::HoverAppend => "hover-append",
            Self::InlayHints => "inlay-hints",
            Self::Diagnostics => "diagnostics",
            Self::Formatting => "formatting",
            Self::SignatureHelp => "signature-help",
            Self::DocumentHighlights => "document-highlights",
            Self::DocumentLinks => "document-links",
            Self::CodeLenses => "code-lenses",
            Self::SelectionRanges => "selection-ranges",
            Self::Folding => "folding",
            Self::Colors => "colors",
            Self::DocumentSymbols => "document-symbols",
            Self::Implementation => "implementation",
            Self::TypeDefinition => "type-definition",
            Self::GutterActions => "gutter-actions",
            Self::HoverActions => "hover-actions",
            Self::Injections => "injections",
            Self::SyntaxDecorations => "syntax-decorations",
            Self::Rename => "rename",
            Self::RenamePolicy => "rename-policy",
            Self::RenderedDoc => "rendered-doc",
        }
    }

    /// Kinds whose host dispatch reads injected documents too: a provider of the kind declared
    /// for an injected language can answer a document of another language.
    fn reads_injections(self) -> bool {
        matches!(
            self,
            Self::Completion
                | Self::Hover
                | Self::Diagnostics
                | Self::Formatting
                | Self::SignatureHelp
                | Self::DocumentHighlights
                | Self::DocumentLinks
                | Self::CodeLenses
                | Self::SelectionRanges
                | Self::Folding
                | Self::Colors
                | Self::DocumentSymbols
                | Self::Implementation
                | Self::TypeDefinition
                | Self::GutterActions
                | Self::HoverActions
        )
    }
}

/// Whether an applicable policy permits the rename. A nonempty reason refuses it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RenamePolicyCheck {
    pub applies: bool,
    pub reason: Option<String>,
}

/// One plugin's rename answer: text edits per file.
pub type RenameEdits = Vec<(std::path::PathBuf, Vec<ide_core::TextEdit>)>;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Decl {
    kinds: Vec<ProviderKind>,
    languages: Vec<String>,
    #[serde(default, rename = "triggerCharacters")]
    trigger_characters: Vec<String>,
}

/// (sequence, plugin, kinds, languages, completion trigger characters) of one declaration.
type Declared = (u64, String, Vec<ProviderKind>, Vec<String>, Vec<String>);

/// Provider declarations of enabled plugins.
#[derive(Default)]
pub struct Providers {
    tab_titles: RwLock<Vec<(u64, String, Vec<globset::GlobMatcher>)>>,
    tab_title_revision: AtomicU64,
    items: RwLock<Vec<Declared>>,
    seq: AtomicU64,
}

impl Providers {
    fn add(self: &Arc<Self>, plugin: String, decl: Decl) -> Disposable {
        let injections = decl.kinds.contains(&ProviderKind::Injections);
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        self.items.write().push((seq, plugin, decl.kinds, decl.languages, decl.trigger_characters));
        if injections {
            self.injections_changed();
        }
        let weak = Arc::downgrade(self);
        Disposable::new(move || {
            if let Some(this) = weak.upgrade() {
                this.items.write().retain(|(s, ..)| *s != seq);
                if injections {
                    this.injections_changed();
                }
            }
        })
    }

    fn injections_changed(self: &Arc<Self>) {
        if editor_plugin_host().is_some_and(|host| Arc::ptr_eq(&host.providers, self)) {
            super::injections::providers_changed();
        }
    }

    fn add_tab_titles(self: &Arc<Self>, plugin: String, globs: Vec<globset::GlobMatcher>) -> Disposable {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        self.tab_titles.write().push((seq, plugin, globs));
        self.tab_title_revision.fetch_add(1, Ordering::Release);
        let weak = Arc::downgrade(self);
        Disposable::new(move || {
            if let Some(this) = weak.upgrade() {
                this.tab_titles.write().retain(|(s, ..)| *s != seq);
                this.tab_title_revision.fetch_add(1, Ordering::Release);
            }
        })
    }

    pub(super) fn tab_title_revision(&self) -> u64 {
        self.tab_title_revision.load(Ordering::Acquire)
    }

    pub(super) fn declares_tab_titles(&self, plugin: &str) -> bool {
        self.tab_titles.read().iter().any(|(_, id, _)| id == plugin)
    }

    fn tab_title_plugins(&self, path: &std::path::Path) -> Vec<String> {
        let Some(name) = path.file_name() else { return Vec::new() };
        let mut seen = HashSet::new();
        self.tab_titles
            .read()
            .iter()
            .filter(|(_, id, globs)| globs.iter().any(|g| g.is_match(name)) && seen.insert(id.clone()))
            .map(|(_, id, _)| id.clone())
            .collect()
    }

    /// Plugins providing `kind` for `language`, in declaration order.
    pub fn plugins_for(&self, kind: ProviderKind, language: &str) -> Vec<String> {
        self.matching::<Vec<_>>(kind, language).into_iter().map(|(plugin, _)| plugin).collect()
    }

    /// Whether any plugin declares `kind` for `language` (`"*"` matches every language).
    pub(super) fn any_for(&self, kind: ProviderKind, language: &str) -> bool {
        self.items.read().iter().any(|(_, _, kinds, languages, _)| {
            kinds.contains(&kind) && languages.iter().any(|l| l == "*" || l == language)
        })
    }

    /// Extra completion trigger characters declared for `language`, sorted and deduplicated.
    pub fn completion_triggers(&self, language: &str) -> Vec<String> {
        let mut out = std::collections::BTreeSet::new();
        for (_, _, kinds, languages, triggers) in self.items.read().iter() {
            if kinds.contains(&ProviderKind::Completion) && languages.iter().any(|l| l == "*" || l == language) {
                out.extend(triggers.iter().cloned());
            }
        }
        out.into_iter().collect()
    }

    /// Languages declared for `kind`, including `"*"` when a plugin asks for every language.
    pub fn languages(&self, kind: ProviderKind) -> Vec<String> {
        self.languages_for(kind, None)
    }

    pub(super) fn languages_for(&self, kind: ProviderKind, plugin: Option<&str>) -> Vec<String> {
        let mut out = Vec::new();
        for (_, id, kinds, languages, _) in self.items.read().iter() {
            if plugin.is_some_and(|p| p != id) || !kinds.contains(&kind) {
                continue;
            }
            for language in languages {
                if !out.contains(language) {
                    out.push(language.clone());
                }
            }
        }
        out
    }

    /// Each plugin's languages declared for `kind`, in declaration order.
    fn languages_by_plugin(&self, kind: ProviderKind) -> Vec<(String, Vec<String>)> {
        let mut out: Vec<(String, Vec<String>)> = Vec::new();
        for (_, plugin, kinds, languages, _) in self.items.read().iter() {
            if !kinds.contains(&kind) {
                continue;
            }
            let at = match out.iter().position(|(id, _)| id == plugin) {
                Some(at) => at,
                None => {
                    out.push((plugin.clone(), Vec::new()));
                    out.len() - 1
                }
            };
            for language in languages {
                if !out[at].1.contains(language) {
                    out[at].1.push(language.clone());
                }
            }
        }
        out
    }

    /// One coherent declaration snapshot, preserving the first match per plugin.
    fn matching<T: FromIterator<(String, u64)>>(&self, kind: ProviderKind, language: &str) -> T {
        let items = self.items.read();
        let mut seen = HashSet::new();
        items
            .iter()
            .filter(|(_, plugin, kinds, languages, _)| {
                kinds.contains(&kind)
                    && languages.iter().any(|l| l == "*" || l == language)
                    && seen.insert(plugin.as_str())
            })
            .map(|(seq, plugin, ..)| (plugin.clone(), *seq))
            .collect()
    }

    pub(super) fn diagnostic_generations(&self, language: &str) -> HashMap<String, u64> {
        if self.any(ProviderKind::Injections) {
            let mut out = HashMap::new();
            for (seq, plugin, kinds, _, _) in self.items.read().iter() {
                if kinds.contains(&ProviderKind::Diagnostics) {
                    out.entry(plugin.clone()).or_insert(*seq);
                }
            }
            out
        } else {
            self.matching(ProviderKind::Diagnostics, language)
        }
    }

    pub(super) fn injection_generations(&self, language: &str) -> HashMap<String, u64> {
        self.matching(ProviderKind::Injections, language)
    }
    pub(super) fn formatter_declarations(&self) -> Vec<(String, Vec<String>)> {
        self.items
            .read()
            .iter()
            .filter(|(_, _, k, _, _)| k.contains(&ProviderKind::Formatting))
            .map(|(_, p, _, l, _)| (p.clone(), l.clone()))
            .collect()
    }
    /// Whether any plugin provides `kind` (for any language).
    pub fn any(&self, kind: ProviderKind) -> bool {
        self.items.read().iter().any(|(_, _, kinds, _, _)| kinds.contains(&kind))
    }
}

pub struct TabTitlesPoint {
    store: Arc<Providers>,
}

impl TabTitlesPoint {
    pub fn new(store: Arc<Providers>) -> Self {
        Self { store }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TabTitlesDecl {
    patterns: Vec<String>,
}

impl ExtensionPoint for TabTitlesPoint {
    fn id(&self) -> &'static str {
        "editorTabTitles"
    }

    fn placement(&self) -> Placement {
        Placement::Workspace
    }

    fn prepare(&self, pkg: &Package, decl: toml::Value) -> Result<Prepared, String> {
        let d: TabTitlesDecl = decode(self.id(), decl)?;
        pkg.manifest.needs_api("contributes.editorTabTitles", 26)?;
        if pkg.manifest.wasm.is_none() || !pkg.manifest.capabilities.all().any(|cap| *cap == Capability::ProjectRead) {
            return Err("contributes.editorTabTitles needs code and the project.read capability".into());
        }
        super::ui_points::file_patterns(&d.patterns, "contributes.editorTabTitles")?;
        let globs = d
            .patterns
            .iter()
            .map(|p| globset::Glob::new(p).map(|g| g.compile_matcher()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        let (store, plugin) = (self.store.clone(), pkg.id().to_owned());
        Ok(Prepared::new(d.patterns.join(", "), move || Ok(store.add_tab_titles(plugin, globs))))
    }
}

pub struct ProvidersPoint {
    store: Arc<Providers>,
}

impl ProvidersPoint {
    pub fn new(store: Arc<Providers>) -> Self {
        Self { store }
    }
}

impl ExtensionPoint for ProvidersPoint {
    fn id(&self) -> &'static str {
        POINT_ID
    }

    fn placement(&self) -> Placement {
        Placement::Workspace
    }

    fn prepare(&self, pkg: &Package, decl: toml::Value) -> Result<Prepared, String> {
        let d: Decl = decode(POINT_ID, decl)?;
        if pkg.manifest.wasm.is_none() {
            return Err("contributes.providers: providers need code (`wasm`)".into());
        }
        if d.kinds.is_empty() || d.languages.is_empty() || d.languages.len() > 64 {
            return Err("contributes.providers: give `kinds` and 1–64 `languages`".into());
        }
        if !d.trigger_characters.is_empty() {
            if !d.kinds.contains(&ProviderKind::Completion) {
                return Err("contributes.providers: `triggerCharacters` needs the `completion` kind".into());
            }
            pkg.manifest.needs_api("contributes.providers: completion trigger characters", 28)?;
            if d.trigger_characters.len() > 16 {
                return Err("contributes.providers: at most 16 `triggerCharacters` are allowed".into());
            }
            for trigger in &d.trigger_characters {
                let mut chars = trigger.chars();
                let valid = chars.next().is_some_and(|c| c.is_ascii_punctuation() && c != '_' && c != '$')
                    && chars.next().is_none();
                if !valid {
                    return Err(format!(
                        "contributes.providers: `triggerCharacters` entries must be one ASCII punctuation character, got {trigger:?}"
                    ));
                }
            }
        }
        if d.kinds.contains(&ProviderKind::SemanticTokens) {
            pkg.manifest.needs_api("contributes.providers: semantic-tokens", 3)?;
        }
        if d.kinds.contains(&ProviderKind::Diagnostics) {
            pkg.manifest.needs_api("contributes.providers: diagnostics", 3)?;
        }
        if d.kinds.contains(&ProviderKind::Hover) {
            pkg.manifest.needs_api("contributes.providers: hover", 3)?;
        }
        if d.kinds.contains(&ProviderKind::HoverAppend) {
            pkg.manifest.needs_api("contributes.providers: hover-append", 24)?;
            if !pkg.manifest.capabilities.all().any(|cap| *cap == Capability::CodeSemantics) {
                return Err("contributes.providers: hover-append needs the `code.semantics` capability".into());
            }
        }
        if d.kinds.contains(&ProviderKind::InlayHints) {
            pkg.manifest.needs_api("contributes.providers: inlay-hints", 3)?;
        }
        if d.kinds.contains(&ProviderKind::SyntaxDecorations) {
            pkg.manifest.needs_api("contributes.providers: syntax-decorations", 20)?;
            if !pkg.manifest.capabilities.all().any(|cap| *cap == Capability::EditorRead) {
                return Err("contributes.providers: syntax-decorations needs the `editor.read` capability".into());
            }
        }
        if d.kinds.iter().any(|k| {
            matches!(
                k,
                ProviderKind::Formatting
                    | ProviderKind::SignatureHelp
                    | ProviderKind::DocumentHighlights
                    | ProviderKind::DocumentLinks
                    | ProviderKind::CodeLenses
                    | ProviderKind::SelectionRanges
                    | ProviderKind::Folding
                    | ProviderKind::Colors
                    | ProviderKind::DocumentSymbols
                    | ProviderKind::Implementation
                    | ProviderKind::TypeDefinition
                    | ProviderKind::GutterActions
                    | ProviderKind::HoverActions
                    | ProviderKind::Injections
            )
        }) {
            pkg.manifest.needs_api("contributes.providers: language features and injections", 4)?;
        }
        if d.kinds.contains(&ProviderKind::HoverActions) {
            pkg.manifest.needs_api("contributes.providers: hover-actions", 14)?;
        }
        if d.kinds.contains(&ProviderKind::Rename) {
            pkg.manifest.needs_api("contributes.providers: rename", 21)?;
        }
        if d.kinds.contains(&ProviderKind::RenamePolicy) {
            pkg.manifest.needs_api("contributes.providers: rename-policy", 27)?;
        }
        if d.kinds.contains(&ProviderKind::RenderedDoc) {
            pkg.manifest.needs_api("contributes.providers: rendered-doc", 25)?;
            if !pkg.manifest.capabilities.all().any(|cap| *cap == Capability::EditorRead) {
                return Err("contributes.providers: rendered-doc needs the `editor.read` capability".into());
            }
        }
        for l in &d.languages {
            if l != "*"
                && (l.is_empty()
                    || l.len() > 64
                    || !l.chars().all(|c| c.is_ascii_alphanumeric() || "-_.+#".contains(c)))
            {
                return Err(format!("contributes.providers: invalid language id {l:?}"));
            }
        }
        let label = format!(
            "{} for {}",
            d.kinds
                .iter()
                .map(|k| serde_json::to_value(k).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default())
                .collect::<Vec<_>>()
                .join(", "),
            d.languages.join(", ")
        );
        let (store, plugin) = (self.store.clone(), pkg.id().to_owned());
        Ok(Prepared::new(label, move || Ok(store.add(plugin, d))))
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SecretDecl {
    name: String,
    label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

/// `[[contributes.secrets]]` (a UI point: Settings › Plugins lists them).
pub(super) fn secret(_pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    let d: SecretDecl = decode(SECRETS_POINT, decl)?;
    validate_item_id(&d.name, "secret name")?;
    if d.label.trim().is_empty() || d.label.len() > 128 || d.description.as_ref().is_some_and(|x| x.len() > 1024) {
        return Err(format!("secret {:?}: `label` 1–128 bytes, `description` up to 1 KiB", d.name));
    }
    let json = serde_json::to_value(&d).map_err(|e| e.to_string())?;
    Ok(UiDecl::new(d.name.clone(), d.label, json))
}

/// One `[[contributes.secretGroups]]` entry: a namespace the plugin fills
/// at runtime with `host::secret_set("<name>/<id>", …)`.
#[derive(Clone, Debug, Deserialize, Serialize, specta::Type)]
pub struct SecretGroupDecl {
    /// Names the group in the manifest and Settings; stable across releases.
    pub name: String,
    /// What the user is storing, in their own words.
    pub label: String,
    /// Where to get the values, or how they are used; may be empty.
    #[serde(default)]
    pub description: Option<String>,
}

pub(super) fn secret_group(pkg: &Package, decl: toml::Value) -> Result<UiDecl, String> {
    pkg.manifest.needs_api("contributes.secretGroups", 26)?;
    let d: SecretGroupDecl = decode(SECRET_GROUPS_POINT, decl)?;
    validate_item_id(&d.name, "secret group name")?;
    if d.label.trim().is_empty() || d.label.len() > 128 || d.description.as_ref().is_some_and(|x| x.len() > 1024) {
        return Err(format!("secret group {:?}: `label` 1–128 bytes, `description` up to 1 KiB", d.name));
    }
    let json = serde_json::to_value(&d).map_err(|e| e.to_string())?;
    Ok(UiDecl::new(d.name.clone(), d.label, json))
}

/// True when `name` is a declared secret, or a `group/entry` pair whose
/// group the plugin declares and whose entry is a valid id.
pub(super) fn secret_name_ok(declared: &[String], groups: &[String], name: &str) -> bool {
    declared.iter().any(|d| d == name)
        || name.split_once('/').is_some_and(|(group, entry)| {
            validate_item_id(entry, "secret group entry").is_ok() && groups.iter().any(|g| g == group)
        })
}

/// The keys a plugin declares under one UI point.
pub(super) fn ui_keys(ui: &UiStore, point: &str, plugin: &str) -> Vec<String> {
    ui.items(point, Some(plugin)).into_iter().map(|c| c.key).collect()
}

// ---- dispatch ---------------------------------------------------------------

use super::{LoadedPlugin, PluginEvent, PluginHost, PluginStatus};
use ide_core::CancellationToken;
use ide_plugin::{
    ActorError, CallError, CodeAction, CompletionItem, InlineSuggestion, LineMarker, Location, Pending, PluginHover,
    PluginInlayHint, ProviderDocument, Runtime, SemanticToken,
};
use std::collections::BTreeSet;
use std::sync::Weak;
use std::time::{Duration, Instant};

fn usable_provider(p: &LoadedPlugin) -> bool {
    let m = p.meta.lock();
    matches!(m.status, PluginStatus::Active | PluginStatus::Inactive) && m.pending.is_empty()
}

/// What the plugins answered for completion in the editor.
#[derive(Debug, Default)]
pub(crate) struct EditorCompletion {
    /// Some plugin completes in the document, so an empty answer still asks again on typing.
    pub covered: bool,
    /// Items with the id of the plugin that gave them and optional resolve token (API 1.21).
    pub items: Vec<(String, CompletionItem, Option<String>)>,
    /// Plugins that marked their items incomplete (API 1.16 `completion-list-provider`).
    pub incomplete: BTreeSet<String>,
}

/// How long a superseded inline completion may take to return after its
/// request was cancelled before it is interrupted.
const CANCEL_GRACE: Duration = Duration::from_millis(250);

static EDITOR_PROVIDERS: RwLock<Option<Weak<PluginHost>>> = RwLock::new(None);

/// Makes `host`'s plugin providers part of completion, code actions, go to
/// definition and inline completion (`None` removes them).
pub fn set_editor_providers(host: Option<&Arc<PluginHost>>) {
    *EDITOR_PROVIDERS.write() = host.map(Arc::downgrade);
    super::injections::providers_changed();
}

/// The plugin host whose providers take part, when any declares `kind`.
pub(crate) fn editor_providers(kind: ProviderKind) -> Option<Arc<PluginHost>> {
    let host = editor_plugin_host()?;
    (host.providers.any(kind) || host.providers.any(ProviderKind::Injections)).then_some(host)
}

pub(crate) fn editor_plugin_host() -> Option<Arc<PluginHost>> {
    EDITOR_PROVIDERS.read().as_ref()?.upgrade()
}

impl PluginHost {
    /// Whether any declared provider can answer `kind` for a document of `language`: a provider
    /// of the kind declared for it, or, for kinds that read injected documents, an injections
    /// provider for it while some plugin declares the kind. Completion also stays covered by an
    /// injections provider alone.
    pub fn provides_for(&self, kind: ProviderKind, language: &str) -> bool {
        self.providers.any_for(kind, language)
            || (kind.reads_injections()
                && self.providers.any_for(ProviderKind::Injections, language)
                && (kind == ProviderKind::Completion || self.providers.any(kind)))
    }

    /// Usable plugins declaring `kind` for `language`.
    pub(super) fn provider_plugins(&self, kind: ProviderKind, language: &str) -> Vec<Arc<LoadedPlugin>> {
        self.providers
            .plugins_for(kind, language)
            .into_iter()
            .filter_map(|id| self.get(&id).ok())
            .filter(|p| usable_provider(p))
            .collect()
    }

    /// The languages a usable plugin declares for `line-markers` along with `language` (`"*"` for
    /// every language), without loading any plugin: a saved file of `language` can change the
    /// markers of the files of these languages.
    pub fn line_marker_languages_with(&self, language: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for (id, languages) in self.providers.languages_by_plugin(ProviderKind::LineMarkers) {
            let covers = languages.iter().any(|l| l == "*" || l == language);
            if !covers || !self.get(&id).is_ok_and(|p| usable_provider(&p)) {
                continue;
            }
            for l in languages {
                if !out.contains(&l) {
                    out.push(l);
                }
            }
        }
        out
    }

    /// Edit-path calls (soft / hard deadline) to every usable plugin that
    /// declares `kind` for `language`, in plugin order, leaving out those that
    /// failed or were late. Each plugin runs on its own thread, so the calls
    /// run at the same time: the wait is the slowest plugin's, not the sum.
    pub(super) fn edit_calls<R: Send + 'static>(
        &self,
        kind: ProviderKind,
        language: &str,
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> Vec<(Arc<LoadedPlugin>, R)> {
        self.edit_calls_plugins(kind, self.provider_plugins(kind, language), f)
    }

    pub(super) fn document_calls<R: Send + 'static>(
        &self,
        kind: ProviderKind,
        doc: &ProviderDocument,
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> Vec<(Arc<LoadedPlugin>, R)> {
        self.document_calls_for(kind, doc, None, f)
    }
    pub(super) fn document_calls_for<R: Send + 'static>(
        &self,
        kind: ProviderKind,
        doc: &ProviderDocument,
        owner: Option<&str>,
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> Vec<(Arc<LoadedPlugin>, R)> {
        self.document_calls_where(kind, doc, |id| owner.is_none_or(|o| o == id), f)
    }
    /// [`Self::document_calls`] for the plugins whose id `keep` accepts.
    pub(super) fn document_calls_where<R: Send + 'static>(
        &self,
        kind: ProviderKind,
        doc: &ProviderDocument,
        keep: impl Fn(&str) -> bool,
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> Vec<(Arc<LoadedPlugin>, R)> {
        self.edit_calls_plugins(kind, self.document_plugins(kind, doc, keep), f)
    }
    /// [`Self::document_calls`] for navigation the user waits for, with its longer deadlines.
    pub(super) fn navigation_calls<R: Send + 'static>(
        &self,
        kind: ProviderKind,
        doc: &ProviderDocument,
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> Vec<(Arc<LoadedPlugin>, R)> {
        let deadlines = (self.limits.navigation_soft, self.limits.navigation_hard);
        self.calls_plugins_late(kind, self.document_plugins(kind, doc, |_| true), deadlines, f).0
    }
    /// [`Self::document_calls`], plus the ids of the plugins whose call was dropped as late.
    pub(super) fn document_calls_late<R: Send + 'static>(
        &self,
        kind: ProviderKind,
        doc: &ProviderDocument,
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> (Vec<(Arc<LoadedPlugin>, R)>, Vec<String>) {
        self.edit_calls_plugins_late(kind, self.document_plugins(kind, doc, |_| true), f)
    }
    fn document_plugins(
        &self,
        kind: ProviderKind,
        doc: &ProviderDocument,
        keep: impl Fn(&str) -> bool,
    ) -> Vec<Arc<LoadedPlugin>> {
        self.provider_plugins(kind, &doc.language)
            .into_iter()
            .filter(|p| self.enabled_for_path(p, &doc.path) && keep(p.id()))
            .collect()
    }
    fn edit_calls_plugins<R: Send + 'static>(
        &self,
        kind: ProviderKind,
        plugins: Vec<Arc<LoadedPlugin>>,
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> Vec<(Arc<LoadedPlugin>, R)> {
        self.edit_calls_plugins_late(kind, plugins, f).0
    }
    /// [`Self::edit_calls_plugins`], plus the ids of the plugins whose call was dropped as late.
    fn edit_calls_plugins_late<R: Send + 'static>(
        &self,
        kind: ProviderKind,
        plugins: Vec<Arc<LoadedPlugin>>,
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> (Vec<(Arc<LoadedPlugin>, R)>, Vec<String>) {
        self.calls_plugins_late(kind, plugins, (self.limits.edit_soft, self.limits.edit_hard), f)
    }
    fn calls_plugins_late<R: Send + 'static>(
        &self,
        kind: ProviderKind,
        plugins: Vec<Arc<LoadedPlugin>>,
        (soft, hard): (Duration, Duration),
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> (Vec<(Arc<LoadedPlugin>, R)>, Vec<String>) {
        let queued: Vec<_> = plugins
            .into_iter()
            .filter_map(|plugin| {
                let (actor, activated) = self.ensure_active(&plugin, None).ok()?;
                if activated {
                    self.changed();
                }
                let f = f.clone();
                let started = Instant::now();
                let call = actor.submit_soft(kind.as_str(), soft, move |rt| f(rt, hard));
                Some((plugin, actor, started, call))
            })
            .collect();
        let mut late = Vec::new();
        let answers = queued
            .into_iter()
            .filter_map(|(plugin, actor, started, call)| {
                let result = call.and_then(Pending::wait);
                if matches!(result, Err(ActorError::SoftTimeout)) {
                    late.push(plugin.id().to_owned());
                }
                self.finish_provider_call(&plugin, &actor, started, result).map(|r| (plugin, r))
            })
            .collect();
        (answers, late)
    }

    fn edit_calls_cancellable<R: Send + 'static>(
        &self,
        kind: ProviderKind,
        plugins: impl IntoIterator<Item = Arc<LoadedPlugin>>,
        cancel: &CancellationToken,
        f: impl FnOnce(&mut Runtime, Duration) -> Result<R, CallError> + Clone + Send + 'static,
    ) -> Vec<(Arc<LoadedPlugin>, R)> {
        let call_name = kind.as_str();
        let dispatch = tracing::dispatcher::get_default(Clone::clone);
        std::thread::scope(|scope| {
            let calls: Vec<_> = plugins
                .into_iter()
                .map(|plugin| {
                    let f = f.clone();
                    let dispatch = dispatch.clone();
                    scope.spawn(move || {
                        tracing::dispatcher::with_default(&dispatch, || {
                            if cancel.is_cancelled() {
                                return None;
                            }
                            let (actor, activated) = self.ensure_active(&plugin, None).ok()?;
                            if activated {
                                self.changed();
                            }
                            let started = Instant::now();
                            let hard = self.limits.edit_hard;
                            let result = actor.call_edit_cancellable(
                                call_name,
                                cancel,
                                CANCEL_GRACE,
                                self.limits.edit_soft,
                                move |rt| f(rt, hard),
                            );
                            let items = self.finish_provider_call(&plugin, &actor, started, result)?;
                            (!cancel.is_cancelled()).then_some((plugin, items))
                        })
                    })
                })
                .collect();
            calls.into_iter().filter_map(|call| call.join().ok().flatten()).collect()
        })
    }

    pub(super) fn finish_provider_call<R>(
        &self,
        plugin: &Arc<LoadedPlugin>,
        actor: &Arc<ide_plugin::Actor>,
        started: Instant,
        result: Result<R, ActorError>,
    ) -> Option<R> {
        let elapsed = started.elapsed();
        match result {
            Ok(r) => {
                self.record_call(plugin, elapsed, true, true);
                Some(r)
            }
            Err(ActorError::SoftTimeout) => {
                plugin.meta.lock().stats.slow_calls += 1;
                None
            }
            Err(ActorError::Cancelled) => None,
            Err(ActorError::Call(CallError::Guest(e))) => {
                self.record_call(plugin, elapsed, !e.is_failure(), true);
                tracing::debug!(plugin = %plugin.id(), "provider: {e}");
                None
            }
            Err(ActorError::Call(CallError::Trap(_)) | ActorError::Stopped) => {
                self.record_call(plugin, elapsed, false, false);
                self.reap(plugin, actor, None);
                None
            }
        }
    }

    pub(super) fn has_document_providers(&self, kind: ProviderKind, doc: &ProviderDocument) -> bool {
        self.provider_plugins(kind, &doc.language).into_iter().any(|p| self.enabled_for_path(&p, &doc.path))
    }

    pub fn provide_completion(
        &self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        trigger: Option<&str>,
    ) -> Vec<(String, CompletionItem)> {
        self.provide_completion_for_editor(doc, at, trigger, None)
            .items
            .into_iter()
            .map(|(plugin, item, _)| (plugin, item))
            .collect()
    }

    /// Completion from the plugins for the editor; with `only`, from those plugins alone (the ones
    /// whose list was incomplete, asked again while the user types on).
    pub(crate) fn provide_completion_for_editor(
        &self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        trigger: Option<&str>,
        only: Option<&BTreeSet<String>>,
    ) -> EditorCompletion {
        // An injection-capable outer document (e.g. SQL embedded in text) may complete at other
        // positions even when `at` is outside an injection, so avoid marking document-wide backoff.
        let mut covered = self.has_document_providers(ProviderKind::Injections, doc);
        let mut incomplete = BTreeSet::new();
        let mut items = Vec::new();
        for (doc, bounds) in self.feature_documents(doc, Some(at)) {
            if self.has_document_providers(ProviderKind::Completion, &doc) {
                covered = true;
            }
            let (d, t) = (Arc::new(doc.clone()), trigger.map(str::to_owned));
            let answers = self.document_calls_where(
                ProviderKind::Completion,
                &doc,
                |id| only.is_none_or(|ids| ids.contains(id)),
                move |rt, timeout| rt.provide_completion_resolve_list(&d, at, t.as_deref(), timeout),
            );
            for (p, list) in answers {
                if list.incomplete {
                    incomplete.insert(p.id().to_owned());
                }
                items.extend(list.items.into_iter().filter_map(|mut entry| {
                    if entry.item.replace.is_some_and(|r| !bounds.contains(r)) {
                        return None;
                    }
                    entry.item.additional_edits.retain(|e| bounds.contains(e.range));
                    Some((p.id().to_owned(), entry.item, entry.data))
                }));
            }
        }
        EditorCompletion { covered, items, incomplete }
    }

    /// Resolves details/edits of a completion item `plugin_id` returned with `data` (API 1.21).
    pub fn resolve_completion_item(
        &self,
        plugin_id: &str,
        doc: &ProviderDocument,
        item_ref: ide_plugin::PluginCompletionItemRef,
        invocation: ide_plugin::Invocation,
    ) -> ide_core::IdeResult<CompletionItem> {
        let d = Arc::new(doc.clone());
        let timeout = self.limits.timeout;
        self.code_call(plugin_id, invocation, "resolving the completion item", move |rt, inv| {
            rt.resolve_completion_item(&d, &item_ref, inv, timeout)
        })
    }

    pub fn provide_code_actions(
        &self,
        doc: &ProviderDocument,
        selection: ide_core::Range,
    ) -> Vec<(String, CodeAction)> {
        let d = Arc::new(doc.clone());
        self.edit_calls(ProviderKind::CodeActions, &doc.language, move |rt, timeout| {
            rt.provide_code_actions(&d, selection, timeout)
        })
        .into_iter()
        .flat_map(|(p, actions)| actions.into_iter().map(move |a| (p.id().to_owned(), a)))
        .collect()
    }

    /// The edits of an action `plugin_id` returned with `data`, now that the
    /// user picked it: a call with the command budget, not the edit path's.
    pub fn resolve_code_action(
        &self,
        plugin_id: &str,
        doc: &ProviderDocument,
        action: CodeAction,
        invocation: ide_plugin::Invocation,
    ) -> ide_core::IdeResult<CodeAction> {
        let d = Arc::new(doc.clone());
        let timeout = self.limits.timeout;
        self.code_call(plugin_id, invocation, "resolving the code action", move |rt, inv| {
            rt.resolve_code_action(&d, &action, inv, timeout)
        })
    }

    /// Shows `path` in window `client` after a code action of `plugin_id` was applied.
    pub fn open_file(&self, plugin_id: &str, client: &str, path: ide_core::IpcPath) {
        let event = PluginEvent::OpenLocation { plugin_id: plugin_id.to_owned(), path, line: 0, column: 0 };
        self.emit(Some(client), event);
    }

    pub fn provide_definition(&self, doc: &ProviderDocument, at: ide_core::Pos) -> Vec<Location> {
        let d = Arc::new(doc.clone());
        self.navigation_calls(ProviderKind::Definition, doc, move |rt, timeout| rt.provide_definition(&d, at, timeout))
            .into_iter()
            .flat_map(|(_, locations)| locations)
            .collect()
    }

    pub fn has_rename_policy_for(&self, doc: &ProviderDocument) -> bool {
        !self.document_plugins(ProviderKind::RenamePolicy, doc, |_| true).is_empty()
    }

    /// A declared policy is an authoritative check, not a best-effort edit provider.
    /// A failed/late check must not quietly permit an edit it could have refused.
    pub fn check_rename_policy(
        &self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        new_name: Option<&str>,
        invocation: ide_plugin::Invocation,
    ) -> ide_core::IdeResult<RenamePolicyCheck> {
        use ide_plugin::RenamePolicyDecision;
        let plugins = self.document_plugins(ProviderKind::RenamePolicy, doc, |_| true);
        let expected = plugins.len();
        let d = Arc::new(doc.clone());
        let name = new_name.map(str::to_owned);
        let answers = self.edit_calls_plugins(ProviderKind::RenamePolicy, plugins, move |rt, timeout| {
            rt.check_rename_policy(&d, at, name.as_deref(), invocation.clone(), timeout)
        });
        let mut check = RenamePolicyCheck::default();
        for (_, answer) in &answers {
            match answer {
                RenamePolicyDecision::NotApplicable => {}
                RenamePolicyDecision::Allowed => check.applies = true,
                RenamePolicyDecision::Rejected(reason) => {
                    check.applies = true;
                    check.reason = Some(if reason.trim().is_empty() {
                        "The plugin refused the rename".into()
                    } else {
                        reason.clone()
                    });
                    return Ok(check);
                }
            }
        }
        if answers.len() != expected {
            return Err(ide_core::IdeError::invalid("A rename policy could not complete. Try again before renaming."));
        }
        Ok(check)
    }

    pub fn provide_prepare_rename(
        &self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        invocation: ide_plugin::Invocation,
    ) -> Vec<(String, ide_plugin::PrepareRenameResult)> {
        let d = Arc::new(doc.clone());
        self.edit_calls(ProviderKind::Rename, &doc.language, move |rt, timeout| {
            rt.provide_prepare_rename(&d, at, invocation.clone(), timeout)
        })
        .into_iter()
        .filter_map(|(p, res)| res.map(|r| (p.id().to_owned(), r)))
        .collect()
    }

    pub fn provide_rename(
        &self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        new_name: &str,
        invocation: ide_plugin::Invocation,
        cancel: &CancellationToken,
    ) -> Vec<(String, RenameEdits)> {
        let d = Arc::new(doc.clone());
        let new_name = new_name.to_owned();
        std::thread::scope(|scope| {
            let calls: Vec<_> = self
                .provider_plugins(ProviderKind::Rename, &doc.language)
                .into_iter()
                .map(|plugin| {
                    let d = d.clone();
                    let new_name = new_name.clone();
                    let invocation = invocation.clone();
                    scope.spawn(move || {
                        if cancel.is_cancelled() {
                            return None;
                        }
                        let (actor, activated) = self.ensure_active(&plugin, None).ok()?;
                        if activated {
                            self.changed();
                        }
                        let started = Instant::now();
                        let timeout = self.limits.timeout;
                        let result = actor.call_cancellable(cancel, CANCEL_GRACE, move |rt| {
                            rt.provide_rename(&d, at, &new_name, invocation, timeout)
                        });
                        let files = self.finish_provider_call(&plugin, &actor, started, result)?;
                        (!cancel.is_cancelled()).then_some((plugin.id().to_owned(), files))
                    })
                })
                .collect();
            calls.into_iter().filter_map(|call| call.join().ok().flatten()).collect()
        })
    }

    /// The markers by plugin id, and the ids of the plugins too late to answer: they gave no
    /// answer, not "no markers".
    pub fn provide_line_markers(&self, doc: &ProviderDocument) -> (Vec<(String, LineMarker)>, Vec<String>) {
        let d = Arc::new(doc.clone());
        let plugins = self.provider_plugins(ProviderKind::LineMarkers, &doc.language);
        let (answers, late) = self.edit_calls_plugins_late(ProviderKind::LineMarkers, plugins, move |rt, timeout| {
            rt.provide_line_markers(&d, timeout)
        });
        let markers = answers
            .into_iter()
            .flat_map(|(p, markers)| markers.into_iter().map(move |m| (p.id().to_owned(), m)))
            .collect();
        (markers, late)
    }

    pub fn provide_semantic_tokens(&self, doc: &ProviderDocument) -> Vec<SemanticToken> {
        let d = Arc::new(doc.clone());
        self.edit_calls(ProviderKind::SemanticTokens, &doc.language, move |rt, timeout| {
            rt.provide_semantic_tokens(&d, timeout)
        })
        .into_iter()
        .flat_map(|(_, tokens)| tokens)
        .collect()
    }

    pub fn provide_diagnostics(
        &self,
        doc: &ProviderDocument,
        cancel: &CancellationToken,
    ) -> Vec<(String, Vec<ide_core::Diagnostic>)> {
        self.provide_project_diagnostics(None, doc, cancel)
    }

    pub(super) fn diagnostic_plugins(
        &self,
        project: Option<&std::path::Path>,
        language: &str,
    ) -> Vec<Arc<LoadedPlugin>> {
        let plugins = if self.providers.any(ProviderKind::Injections) {
            self.providers
                .diagnostic_generations(language)
                .keys()
                .filter_map(|id| self.get(id).ok())
                .filter(|p| {
                    let m = p.meta.lock();
                    matches!(m.status, PluginStatus::Active | PluginStatus::Inactive) && m.pending.is_empty()
                })
                .collect()
        } else {
            self.provider_plugins(ProviderKind::Diagnostics, language)
        };
        plugins.into_iter().filter(|p| self.enabled_for_project(p, project)).collect()
    }

    pub(super) fn provide_project_diagnostics(
        &self,
        project: Option<&std::path::Path>,
        doc: &ProviderDocument,
        cancel: &CancellationToken,
    ) -> Vec<(String, Vec<ide_core::Diagnostic>)> {
        let mut out = std::collections::BTreeMap::<String, Vec<ide_core::Diagnostic>>::new();
        for (d, bounds) in self.feature_documents(doc, None) {
            if cancel.is_cancelled() {
                break;
            }
            for (id, items) in self.provide_document_diagnostics(project, &d, cancel) {
                out.entry(id).or_default().extend(items.into_iter().filter(|i| bounds.contains(i.range)));
            }
        }
        out.into_iter()
            .map(|(id, mut items)| {
                items.truncate(5000);
                (id, items)
            })
            .collect()
    }

    fn provide_document_diagnostics(
        &self,
        project: Option<&std::path::Path>,
        doc: &ProviderDocument,
        cancel: &CancellationToken,
    ) -> Vec<(String, Vec<ide_core::Diagnostic>)> {
        let mut plugins = self
            .provider_plugins(ProviderKind::Diagnostics, &doc.language)
            .into_iter()
            .filter(|p| self.enabled_for_project(p, project))
            .peekable();
        if plugins.peek().is_none() {
            return Vec::new();
        }
        let doc = Arc::new(doc.clone());
        self.edit_calls_cancellable(ProviderKind::Diagnostics, plugins, cancel, move |rt, timeout| {
            rt.provide_diagnostics(&doc, timeout)
        })
        .into_iter()
        .map(|(plugin, items)| (plugin.id().to_owned(), items))
        .collect()
    }

    pub fn provide_hover(&self, doc: &ProviderDocument, at: ide_core::Pos) -> Vec<PluginHover> {
        self.feature_documents(doc, Some(at))
            .into_iter()
            .flat_map(|(doc, bounds)| {
                let d = Arc::new(doc.clone());
                self.document_calls(ProviderKind::Hover, &doc, move |rt, timeout| rt.provide_hover(&d, at, timeout))
                    .into_iter()
                    .filter_map(|(_, h)| h)
                    .filter(move |h| h.range.is_none_or(|r| bounds.contains(r)))
            })
            .collect()
    }

    fn can_append_hover(&self, plugin: &LoadedPlugin, path: &std::path::Path) -> bool {
        if !self.enabled_for_path(plugin, path) {
            return false;
        }
        self.ledger
            .lock()
            .get(&plugin.subject())
            .is_some_and(|grant| grant.confirmed && grant.has(&Capability::CodeSemantics))
    }

    pub(crate) fn has_hover_append(&self, path: &std::path::Path, language: &str) -> bool {
        self.provider_plugins(ProviderKind::HoverAppend, language).into_iter().any(|p| self.can_append_hover(&p, path))
    }

    /// Mouse hover only, using the language server's unmerged documentation.
    pub fn provide_hover_append(
        &self,
        path: &std::path::Path,
        language: &str,
        markup: ide_lsp::types::Markup,
        invocation: ide_plugin::Invocation,
        cancel: &CancellationToken,
    ) -> Vec<String> {
        let markup = Arc::new(markup);
        let timeout = Duration::from_secs(5);
        std::thread::scope(|scope| {
            let calls: Vec<_> = self
                .provider_plugins(ProviderKind::HoverAppend, language)
                .into_iter()
                .filter(|p| self.can_append_hover(p, path))
                .take(4)
                .map(|plugin| {
                    let markup = Arc::clone(&markup);
                    let invocation = invocation.clone();
                    let language = language.to_owned();
                    scope.spawn(move || {
                        if cancel.is_cancelled() || !self.can_append_hover(&plugin, path) {
                            return None;
                        }
                        let (actor, activated) = self.ensure_active(&plugin, None).ok()?;
                        if activated {
                            self.changed();
                        }
                        let started = Instant::now();
                        let result = actor.call_bounded(cancel, CANCEL_GRACE, timeout, move |rt| {
                            rt.provide_hover_append(&language, &markup.kind, &markup.value, invocation, timeout)
                        });
                        let answer = self.finish_provider_call(&plugin, &actor, started, result)?;
                        (!cancel.is_cancelled() && self.can_append_hover(&plugin, path)).then_some(answer).flatten()
                    })
                })
                .collect();
            calls.into_iter().filter_map(|call| call.join().ok().flatten()).collect()
        })
    }

    pub fn provide_inlay_hints(&self, doc: &ProviderDocument, range: ide_core::Range) -> Vec<PluginInlayHint> {
        let d = Arc::new(doc.clone());
        self.edit_calls(ProviderKind::InlayHints, &doc.language, move |rt, timeout| {
            rt.provide_inlay_hints(&d, range, timeout)
        })
        .into_iter()
        .flat_map(|(_, hints)| hints)
        .collect()
    }

    /// Theme-token marks for one open document. Plugins that do not declare the
    /// language are not called. An invalid snapshot calls none of them.
    pub fn provide_syntax_decorations(
        &self,
        doc: &ProviderDocument,
        ranges: &[ide_core::Range],
        nodes: &[ide_plugin::SyntaxNodeSnapshot],
        cancel: &CancellationToken,
    ) -> Vec<ide_plugin::SyntaxDecoration> {
        if ranges.is_empty() || nodes.is_empty() || cancel.is_cancelled() {
            return Vec::new();
        }
        let plugins: Vec<_> =
            self.syntax_decoration_plugins(&doc.language).filter(|p| self.enabled_for_path(p, &doc.path)).collect();
        if plugins.is_empty() || ide_plugin::validate_syntax_snapshot(&doc.text, ranges, nodes).is_err() {
            return Vec::new();
        }
        let owned_ranges = Arc::<[_]>::from(ranges);
        let owned_nodes = Arc::<[_]>::from(nodes);
        let d = Arc::new(doc.clone());
        self.edit_calls_cancellable(ProviderKind::SyntaxDecorations, plugins, cancel, move |rt, timeout| {
            rt.provide_syntax_decorations(&d, &owned_ranges, &owned_nodes, timeout)
        })
        .into_iter()
        .flat_map(|(plugin, marks)| {
            let id = plugin.id().to_owned();
            ide_plugin::filter_syntax_marks(&doc.text, ranges, marks).into_iter().map(move |mark| {
                ide_plugin::SyntaxDecoration {
                    plugin: id.clone(),
                    range: mark.range,
                    token: mark.token,
                    foreground: mark.foreground,
                }
            })
        })
        .take(ide_plugin::MAX_SYNTAX_MARKS)
        .collect()
    }

    fn syntax_decoration_plugins(&self, language: &str) -> impl Iterator<Item = Arc<LoadedPlugin>> {
        self.provider_plugins(ProviderKind::SyntaxDecorations, language)
            .into_iter()
            .filter(|plugin| plugin.meta.lock().granted.contains(&Capability::EditorRead))
    }

    /// Languages with a `syntax-decorations` provider, without loading any plugin.
    pub fn syntax_decoration_languages(&self) -> Vec<String> {
        self.providers
            .languages(ProviderKind::SyntaxDecorations)
            .into_iter()
            .filter(|language| self.syntax_decoration_plugins(language).next().is_some())
            .collect()
    }

    /// Whether a usable plugin offers ghost text for `language`.
    pub fn offers_inline_completion(&self, language: &str) -> bool {
        !self.provider_plugins(ProviderKind::InlineCompletion, language).is_empty()
    }

    /// Extra completion trigger characters declared by enabled plugins for `language`.
    pub fn completion_triggers(&self, language: &str) -> Vec<String> {
        self.providers.completion_triggers(language)
    }

    /// Ghost text variants of every plugin offering some, in provider order,
    /// each tagged with its plugin's id. The plugins are asked at once. Not
    /// bound by the edit-path soft deadline (they may need the network) but by
    /// `cancel`: the editor cancels a request as soon as the user types on.
    pub fn provide_inline_completion(
        &self,
        doc: &ProviderDocument,
        at: ide_core::Pos,
        cancel: &CancellationToken,
    ) -> Vec<(String, InlineSuggestion)> {
        let plugins = self.provider_plugins(ProviderKind::InlineCompletion, &doc.language);
        let ask = |p: &Arc<LoadedPlugin>| -> Vec<InlineSuggestion> {
            if cancel.is_cancelled() {
                return Vec::new();
            }
            let Ok((actor, activated)) = self.ensure_active(p, None) else { return Vec::new() };
            if activated {
                self.changed();
            }
            let (d, timeout) = (doc.clone(), self.limits.timeout);
            let started = Instant::now();
            let result =
                actor.call_cancellable(cancel, CANCEL_GRACE, move |rt| rt.provide_inline_completion(&d, at, timeout));
            self.finish_provider_call(p, &actor, started, result).unwrap_or_default()
        };
        let answers: Vec<Vec<InlineSuggestion>> = match plugins.as_slice() {
            [] => Vec::new(),
            [only] => vec![ask(only)],
            many => std::thread::scope(|scope| {
                let asked: Vec<_> = many.iter().map(|p| scope.spawn(|| ask(p))).collect();
                asked.into_iter().map(|h| h.join().unwrap_or_default()).collect()
            }),
        };
        plugins.iter().zip(answers).flat_map(|(p, items)| items.into_iter().map(|s| (p.id().to_owned(), s))).collect()
    }

    /// First usable, matching provider supplying a title or tooltip, in declaration order.
    pub fn provide_editor_tab_title(
        &self,
        project: &std::path::Path,
        path: &std::path::Path,
        invocation: ide_plugin::Invocation,
        cancel: &CancellationToken,
    ) -> Option<ide_plugin::EditorTabPresentation> {
        if !path.starts_with(project) || path.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
            return None;
        }
        for p in self.providers.tab_title_plugins(path).into_iter().filter_map(|id| self.get(&id).ok()) {
            if cancel.is_cancelled() {
                return None;
            }
            if !usable_provider(&p)
                || !self.enabled_for_path(&p, path)
                || !p.meta.lock().granted.contains(&Capability::ProjectRead)
            {
                continue;
            }
            let Ok((actor, activated)) = self.ensure_active(&p, None) else { continue };
            if activated {
                self.changed();
            }
            let (project, path, invocation) = (project.to_owned(), path.to_owned(), invocation.clone());
            let started = Instant::now();
            let result = actor.call_cancellable(cancel, CANCEL_GRACE, move |rt| {
                rt.provide_editor_tab_title(&project, &path, invocation, Duration::from_millis(500))
            });
            if let Some(Some(answer)) = self.finish_provider_call(&p, &actor, started, result) {
                return Some(answer);
            }
        }
        None
    }

    /// Alternate HTML for one rendered doc comment: the first enabled plugin declaring
    /// `rendered-doc` for its language with the `editor.read` grant that answers.
    pub fn provide_rendered_doc(
        &self,
        path: &std::path::Path,
        doc: &ide_plugin::RenderedDoc,
        invocation: ide_plugin::Invocation,
        cancel: &CancellationToken,
    ) -> Option<String> {
        let timeout = Duration::from_millis(500);
        for p in self.provider_plugins(ProviderKind::RenderedDoc, &doc.language) {
            if cancel.is_cancelled() {
                return None;
            }
            if !self.enabled_for_path(&p, path) || !p.meta.lock().granted.contains(&Capability::EditorRead) {
                continue;
            }
            let Ok((actor, activated)) = self.ensure_active(&p, None) else { continue };
            if activated {
                self.changed();
            }
            let (doc, invocation) = (doc.clone(), invocation.clone());
            let started = Instant::now();
            let result = actor
                .call_cancellable(cancel, CANCEL_GRACE, move |rt| rt.provide_rendered_doc(&doc, invocation, timeout));
            if let Some(Some(html)) = self.finish_provider_call(&p, &actor, started, result) {
                return Some(html);
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tab_title_declarations_require_api_code_and_valid_file_patterns() {
        let point = TabTitlesPoint::new(Arc::new(Providers::default()));
        let manifest = r#"id = "fixture"
name = "Fixture"
version = "1.0.0"
engines.openidea = "^1.26"
wasm = "plugin.wasm"
[capabilities]
optional = ["project.read"]
"#;
        let check = |manifest: &str, declaration: &str| {
            let pkg = Package::new(ide_extension::Manifest::parse(manifest).unwrap(), "/fixture".into());
            point.prepare(&pkg, toml::from_str(declaration).unwrap()).is_ok()
        };
        let good = r#"patterns = ["module.yaml", "*.catalog"]"#;
        assert!(check(manifest, good));
        assert!(!check(&manifest.replace("^1.26", "^1.25"), good));
        assert!(!check(&manifest.replace("optional = [\"project.read\"]", "optional = []"), good));
        assert!(!check(manifest, r#"patterns = ["src/module.yaml"]"#));
        assert!(!check(manifest, r#"patterns = []"#));
    }

    #[test]
    fn tab_title_patterns_match_basename_once_in_declaration_order() {
        let providers = Arc::new(Providers::default());
        let matcher = |p: &str| globset::Glob::new(p).unwrap().compile_matcher();
        let first = providers.add_tab_titles("first".into(), vec![matcher("module.yaml"), matcher("*.yaml")]);
        let _second = providers.add_tab_titles("second".into(), vec![matcher("module.yaml")]);
        let _more = providers.add_tab_titles("first".into(), vec![matcher("*.yaml")]);
        let path = std::path::Path::new("/p/module.yaml");
        assert_eq!(providers.tab_title_plugins(path), vec!["first", "second"]);
        assert!(providers.tab_title_plugins(std::path::Path::new("/p/module.yaml/other.txt")).is_empty());
        drop(first);
        assert_eq!(providers.tab_title_plugins(path), vec!["second", "first"]);
    }

    #[test]
    fn any_for_matches_language_and_wildcard() {
        let providers = Arc::new(Providers::default());
        let declare = |plugin: &str, kind, languages: &[&str]| {
            providers.add(
                plugin.into(),
                Decl {
                    kinds: vec![kind],
                    languages: languages.iter().map(|l| (*l).into()).collect(),
                    trigger_characters: Vec::new(),
                },
            )
        };
        let _a = declare("a", ProviderKind::Colors, &["text"]);
        let _b = declare("b", ProviderKind::LineMarkers, &["*"]);
        assert!(providers.any_for(ProviderKind::Colors, "text"));
        assert!(!providers.any_for(ProviderKind::Colors, "rust"));
        assert!(providers.any_for(ProviderKind::LineMarkers, "rust"));
        assert!(!providers.any_for(ProviderKind::Hover, "text"));
    }

    #[test]
    fn provider_snapshots_preserve_order_first_generation_and_language_matching() {
        let providers = Arc::new(Providers::default());
        let declare = |plugin: &str, kind, language: &str| {
            providers.add(
                plugin.into(),
                Decl { kinds: vec![kind], languages: vec![language.into()], trigger_characters: Vec::new() },
            )
        };
        let mut declarations = Vec::new();
        declarations.push(declare("unrelated", ProviderKind::Hover, "*"));
        declarations.push(declare("other-language", ProviderKind::Diagnostics, "rust"));
        for i in 0..256 {
            let plugin = format!("plugin-{i}");
            declarations.push(declare(&plugin, ProviderKind::Diagnostics, "text"));
            declarations.push(declare(&plugin, ProviderKind::Diagnostics, "*"));
        }
        let expected: Vec<_> = (0..256).map(|i| format!("plugin-{i}")).collect();
        assert_eq!(providers.plugins_for(ProviderKind::Diagnostics, "text"), expected);
        let before = providers.diagnostic_generations("text");
        assert_eq!(before.len(), 256);
        assert_eq!(before["plugin-0"], 2);
        assert_eq!(providers.diagnostic_generations("rust").len(), 257);
        assert_eq!(providers.plugins_for(ProviderKind::Hover, "text"), ["unrelated"]);
        // Removing the first matching declaration must invalidate its generation,
        // even while a second declaration still provides the same language.
        drop(declarations.remove(2));
        let after = providers.diagnostic_generations("text");
        assert_eq!(after["plugin-0"], 3);
        assert_ne!(before["plugin-0"], after["plugin-0"]);
        drop(declarations);
        assert!(providers.diagnostic_generations("text").is_empty());
        let _reloaded = declare("plugin-0", ProviderKind::Diagnostics, "text");
        assert_ne!(providers.diagnostic_generations("text")["plugin-0"], after["plugin-0"]);
    }

    #[test]
    fn rename_policy_requires_api27() {
        use ide_extension::{Manifest, Package};
        let point = ProvidersPoint::new(Arc::new(Providers::default()));
        for (api, valid) in [("^1.26", false), ("^1.27", true)] {
            let source = format!("id='p'\nname='P'\nversion='1.0.0'\nwasm='p.wasm'\nengines.openidea='{api}'");
            let pkg = Package::new(Manifest::parse(&source).unwrap(), std::path::PathBuf::from("/unused"));
            let decl = toml::from_str("kinds=['rename-policy']\nlanguages=['toml']").unwrap();
            assert_eq!(point.prepare(&pkg, decl).is_ok(), valid, "{api}");
        }
    }

    #[test]
    fn rename_provider_requires_api21() {
        use ide_extension::{Manifest, Package};
        let point = ProvidersPoint::new(Arc::new(Providers::default()));
        for (api, valid) in [("^1.20", false), ("^1.21", true)] {
            let source = format!("id='p'\nname='P'\nversion='1.0.0'\nwasm='p.wasm'\nengines.openidea='{api}'");
            let pkg = Package::new(Manifest::parse(&source).unwrap(), std::path::PathBuf::from("/unused"));
            let decl = toml::from_str("kinds=['rename']\nlanguages=['xml']").unwrap();
            assert_eq!(point.prepare(&pkg, decl).is_ok(), valid, "{api}");
        }
    }

    #[test]
    fn completion_trigger_characters_require_completion_api28_and_punctuation() {
        use ide_extension::{Manifest, Package};
        let point = ProvidersPoint::new(Arc::new(Providers::default()));
        let pkg = |api: &str| {
            let source = format!("id='p'\nname='P'\nversion='1.0.0'\nwasm='p.wasm'\nengines.openidea='{api}'");
            Package::new(Manifest::parse(&source).unwrap(), std::path::PathBuf::from("/unused"))
        };
        let decl: toml::Value =
            toml::from_str("kinds=['completion']\nlanguages=['xidl']\ntriggerCharacters=['\"']").unwrap();
        for (api, valid) in [("^1.27", false), ("^1.28", true)] {
            assert_eq!(point.prepare(&pkg(api), decl.clone()).is_ok(), valid, "{api}");
        }
        let wrong_kind: toml::Value =
            toml::from_str("kinds=['definition']\nlanguages=['xidl']\ntriggerCharacters=['\"']").unwrap();
        assert!(point.prepare(&pkg("^1.28"), wrong_kind).is_err());
        for trigger in ["ab", "a", "_", "$", " "] {
            let decl: toml::Value =
                toml::from_str(&format!("kinds=['completion']\nlanguages=['xidl']\ntriggerCharacters=['{trigger}']"))
                    .unwrap();
            assert!(point.prepare(&pkg("^1.28"), decl).is_err(), "{trigger:?}");
        }
        let many = (0..17).map(|_| "'!'").collect::<Vec<_>>().join(",");
        let decl: toml::Value =
            toml::from_str(&format!("kinds=['completion']\nlanguages=['xidl']\ntriggerCharacters=[{many}]")).unwrap();
        assert!(point.prepare(&pkg("^1.28"), decl).is_err());
    }

    #[test]
    fn completion_trigger_characters_are_sorted_deduplicated_and_language_scoped() {
        let providers = Arc::new(Providers::default());
        let declare = |plugin: &str, languages: &[&str], trigger_characters: &[&str]| {
            providers.add(
                plugin.into(),
                Decl {
                    kinds: vec![ProviderKind::Completion],
                    languages: languages.iter().map(|l| (*l).into()).collect(),
                    trigger_characters: trigger_characters.iter().map(|t| (*t).into()).collect(),
                },
            )
        };
        let xidl = declare("xidl", &["xidl"], &["\"", "@", "\""]);
        let _any = declare("any", &["*"], &[":", "@"]);
        let _hover = providers.add(
            "hover".into(),
            Decl {
                kinds: vec![ProviderKind::Hover],
                languages: vec!["xidl".into()],
                trigger_characters: vec![".".into()],
            },
        );
        assert_eq!(providers.completion_triggers("xidl"), vec!["\"", ":", "@"]);
        assert_eq!(providers.completion_triggers("rust"), vec![":", "@"]);
        drop(xidl);
        assert_eq!(providers.completion_triggers("xidl"), vec![":", "@"]);
    }
}
